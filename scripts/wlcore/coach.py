"""Structured coaching state: planned sessions, pain records, onboarding, and "what now?".

Everything here is decided by code so that any connected assistant behaves the same way:
which thing to do next, whether a message is worth sending, and which loads are too big a jump.

Rules
  next action      onboarding → unreported sessions (≤7 days) → today's plan → make a plan → rest
  computed weight  a planned main lift without weight_kg is prescribed from the latest estimate when read
  heavy guard      a planned load may not exceed the prescription by more than one increment (main lifts), or
                   the best estimated set of the last 5 sessions by more than 10% (others), without a stated reason
  pain guard       an exercise with an active pain record is never planned above its last load, reason or not;
                   at severity ≥ 7 it is not planned at all
"""
from __future__ import annotations

import math
from datetime import date, timedelta

from . import estimate as est
from .model import PLAN_ITEMS, REPS_SPEC
from .store import Store

REPORT_DAYS = 7        # ask about an unreported session this long, then suggest closing it
NUDGE_DAYS = 3         # …but only message first about it this long
LAYOFF_DAYS = 7
SEVERE = 7
DELOAD_MARK = "디로드"
BASELINE_TITLE = "온보딩 기준 기록"
WEEK = "월화수목금토일"


class CoachError(ValueError):
    pass


def day(s: str) -> date:
    try:
        return date.fromisoformat(s)
    except (TypeError, ValueError):
        raise CoachError(f"날짜 '{s}'는 YYYY-MM-DD 형식이어야 함") from None


def dlabel(s: str) -> str:
    d = day(s)
    return f"{d.month}/{d.day}({WEEK[d.weekday()]})"


def num(v) -> str:
    return "" if v is None else f"{v:g}"


def low_reps(reps: str) -> int:
    return int(str(reps).rstrip("+").split("-")[0])


def _names(store: Store) -> dict[str, str]:
    return {e["exercise_id"]: e["name_ko"] for e in store.rows("exercises")}


def step_of(store: Store, exercise_id: str) -> float:
    e = store.find("exercises", exercise_id=exercise_id)
    return (e[0]["increment_kg"] if e else None) or 5


# ---------------------------------------------------------------- pain
def active_pains(store: Store, exercise_id: str | None = None) -> list[dict]:
    out = [p for p in store.rows("pains") if p["status"] == "active"]
    if exercise_id:
        out = [p for p in out if exercise_id in (p["exercises"] or "").split(";")]
    return out


def report_pain(store: Store, today: str, area: str, severity: int | None = None, exercises: list[str] | None = None,
                resolved: bool = False, note: str | None = None) -> str:
    area = area.strip()
    if not area:
        raise CoachError("부위가 비었음")
    known = {e["exercise_id"] for e in store.rows("exercises")}
    unknown = [x for x in exercises or [] if x not in known]
    if unknown:
        raise CoachError(f"운동 {unknown} 없음 — find_exercise로 id를 찾을 것")
    cur = next((p for p in active_pains(store) if p["area"] == area), None)
    if resolved:
        if not cur:
            raise CoachError(f"진행 중인 '{area}' 통증 기록이 없음 (있는 것: {[p['area'] for p in active_pains(store)]})")
        store.update("pains", {"pain_id": cur["pain_id"]}, {"status": "resolved", "resolved_date": today})
        return f"'{area}' 통증 해제. 증량 제한도 풀림. 첫 세션은 평소보다 가볍게 시작하고 반응을 물을 것"
    if severity is None and not cur:
        raise CoachError("심한 정도(1–10)를 물어본 뒤 severity로 넣을 것")
    if cur:
        ids = sorted(set((cur["exercises"] or "").split(";")) - {""} | set(exercises or []))
        store.update("pains", {"pain_id": cur["pain_id"]},
                     {"severity": severity if severity is not None else cur["severity"], "exercises": ";".join(ids),
                      "note": note or cur["note"]})
        since, sev = cur["date"], severity if severity is not None else cur["severity"]
    else:
        ids, since, sev = sorted(set(exercises or [])), today, severity
        n = 1 + sum(p["pain_id"].startswith(today) for p in store.rows("pains"))
        store.add("pains", [{"pain_id": f"{today}-{n}", "date": today, "area": area, "severity": severity,
                             "status": "active", "exercises": ";".join(ids), "note": note}])
    out = [f"통증 기록: {area} {sev}/10 ({dlabel(since)}부터)"]
    out.append(f"  증량 멈춤: {', '.join(ids)}" if ids else "  관련 운동이 비어 있어 증량 제한이 걸리지 않음 — 어떤 동작에서 아픈지 물을 것")
    if (sev or 0) >= SEVERE or (day(today) - day(since)).days >= 7:
        out.append("  전문가(의사·물리치료사) 확인을 권할 것. 진단하지 않는다")
    planned = [f"{s['date']} {i['exercise_id']}" for s in upcoming(store, today) for i in items_of(store, s["session_id"])
               if i["exercise_id"] in ids]
    if planned:
        out.append(f"  앞으로의 계획에 있음: {', '.join(planned[:6])} — skills/exercise-swap/SKILL.md로 대체를 검토")
    return "\n".join(out)


# ---------------------------------------------------------------- plan: read
def upcoming(store: Store, today: str) -> list[dict]:
    return sorted((s for s in store.rows("sessions") if s["status"] == "planned" and s["date"] >= today), key=lambda s: s["date"])


def items_of(store: Store, session_id: str) -> list[dict]:
    return store.find("plan_items", session_id=session_id)


def last_load(store: Store, exercise_id: str, before: str | None = None) -> float | None:
    """Heaviest weight in the most recent session of this exercise."""
    xs = [s for s in store.find("sets", exercise_id=exercise_id) if s["weight_kg"] is not None and s["reps"]
          and s["set_type"] != "warmup" and (not before or s["date"] < before)]
    if not xs:
        return None
    latest = max(s["date"] for s in xs)
    return max(s["weight_kg"] for s in xs if s["date"] == latest)


def planned_weight(store: Store, item: dict, before: str | None = None) -> tuple[float | None, str]:
    """(weight, why). `before` limits the evidence to sessions earlier than that date."""
    w, why = item["weight_kg"], ""
    if w is None and item["exercise_id"] in est.MAIN and item["rpe"] is not None:
        as_of = (day(before) - timedelta(days=1)).isoformat() if before else None
        w = est.prescribed_weight(store.rows("sets"), item["exercise_id"], low_reps(item["reps"]), item["rpe"],
                                  step_of(store, item["exercise_id"]), as_of)
        why = "최근 탑세트로 계산" if w is not None else "기준 기록 없음: RPE로 무게 찾기"
    if active_pains(store, item["exercise_id"]):
        cap = last_load(store, item["exercise_id"], before)
        if w is not None and cap is not None and w > cap:
            w, why = cap, "통증 기록 때문에 지난번 무게로 제한"
    return w, why


def plan_lines(store: Store, session_id: str) -> list[str]:
    names, out = _names(store), []
    for n, i in enumerate(items_of(store, session_id), 1):
        w, why = planned_weight(store, i)
        kind = {"top": " 탑", "backoff": " 백오프", "amrap": " AMRAP"}.get(i["set_type"], "")
        load = f"{num(w)}kg × " if w is not None else ""
        tail = "; ".join(x for x in (why, i["note"]) if x)
        out.append(f"  {n}. {names.get(i['exercise_id'], i['exercise_id'])}{kind} {load}{i['reps']}회 × {i['sets']}세트"
                   + (f" @{num(i['rpe'])}" if i["rpe"] is not None else "") + (f"  ({tail})" if tail else "")
                   + f"  [{i['exercise_id']}]")
    return out


def session_text(store: Store, s: dict) -> str:
    head = f"[{s['session_id']}] {s['title'] or '세션'}" + (f" · {s['block'] or ''} {s['program_day'] or ''}".rstrip() if s["block"] or s["program_day"] else "")
    lines = plan_lines(store, s["session_id"])
    if not lines:
        lines = ["  (종목이 등록되지 않은 세션. status.md와 현재 블록 문서의 처방을 따르고, 가능하면 plan_sessions로 등록)"]
    return "\n".join([head] + ([f"  메모: {s['notes']}"] if s["notes"] else []) + lines)


# ---------------------------------------------------------------- plan: write
def _check_item(store: Store, i: dict, reason: str | None) -> None:
    eid = i["exercise_id"]
    if not store.find("exercises", exercise_id=eid):
        raise CoachError(f"운동 '{eid}' 없음 — find_exercise로 찾거나 add_exercise로 추가")
    if not REPS_SPEC.match(str(i["reps"])):
        raise CoachError(f"{eid}: 횟수 '{i['reps']}' 형식 아님 (5, 3+, 8-12)")
    main = eid in est.MAIN
    if main and i["set_type"] != "warmup" and i.get("rpe") is None:
        raise CoachError(f"{eid}: 3대 운동은 목표 RPE가 필요")
    pains = active_pains(store, eid)
    if any((p["severity"] or 0) >= SEVERE for p in pains):
        raise CoachError(f"{eid}: '{pains[0]['area']}' 통증이 심해({pains[0]['severity']}/10) 계획에 넣지 않음. "
                         "대체 종목(skills/exercise-swap)과 전문가 확인을 안내할 것")
    w = i.get("weight_kg")
    if w is None or i["set_type"] == "warmup":
        return
    if pains:
        cap = last_load(store, eid)
        if cap is not None and w > cap:
            raise CoachError(f"{eid}: 통증 기록('{pains[0]['area']}')이 있어 지난번 {num(cap)}kg보다 올릴 수 없음. "
                             "나았으면 report_pain(resolved=true) 먼저")
    if reason:
        return
    if main:
        step = step_of(store, eid)
        calc = est.prescribed_weight(store.rows("sets"), eid, low_reps(i["reps"]), i["rpe"], step)
        if calc is not None and w > calc + step:
            raise CoachError(f"{eid}: {num(w)}kg × {i['reps']} @{num(i['rpe'])}는 계산 무게 {num(calc)}kg보다 한 단계 넘게 무거움. "
                             "무게를 비워 자동 계산에 맡기거나, 사용자가 이유를 알고 원하면 override_reason에 적을 것")
        return
    xs = [s for s in store.find("sets", exercise_id=eid) if s["weight_kg"] and s["weight_kg"] > 0 and s["reps"] and s["set_type"] != "warmup"]
    recent = sorted({s["date"] for s in xs})[-5:]
    best = max((s["weight_kg"] * (1 + s["reps"] / 30) for s in xs if s["date"] in recent), default=None)
    if best and w * (1 + low_reps(i["reps"]) / 30) > best * 1.10 and w > (last_load(store, eid) or 0) + step_of(store, eid):
        raise CoachError(f"{eid}: {num(w)}kg × {i['reps']}는 최근 기록보다 10% 넘게 무거움 (지난번 {num(last_load(store, eid))}kg). "
                         "낮추거나 override_reason에 이유를 적을 것")


def plan_sessions(store: Store, today: str, sessions: list[dict], override_reason: str | None = None) -> str:
    """Create or replace planned sessions with their exercises. All or nothing."""
    if not sessions:
        raise CoachError("sessions가 비었음")
    dates = [s["date"] for s in sessions]
    if len(set(dates)) != len(dates):
        raise CoachError("같은 날짜가 두 번 있음")
    rows_s, rows_i = [dict(r) for r in store.rows("sessions")], list(store.rows("plan_items"))
    touched = []
    for p in sessions:
        d = p["date"]
        if day(d) < day(today):
            raise CoachError(f"{d}: 지난 날짜는 계획할 수 없음 (오늘 {today})")
        if not p.get("items"):
            raise CoachError(f"{d}: items가 비었음")
        for i in p["items"]:
            _check_item(store, i, override_reason)
        same = [r for r in rows_s if r["date"] == d]
        if any(r["status"] == "done" for r in same):
            raise CoachError(f"{d}: 이미 운동 기록이 있는 날. 다른 날짜로 계획할 것")
        fields = {k: p.get(k) for k in ("title", "block", "program_day", "notes")}
        if same:
            r = same[0]
            r.update({k: v for k, v in fields.items() if v is not None}, status="planned")
        else:
            r = {"session_id": d, "date": d, "status": "planned", **fields}
            rows_s.append(r)
        if override_reason:
            r["notes"] = "; ".join(x for x in (r.get("notes"), f"무거운 처방 이유: {override_reason}") if x)
        rows_i = [x for x in rows_i if x["session_id"] != r["session_id"]]
        for n, i in enumerate(p["items"], 1):
            rows_i.append({"session_id": r["session_id"], "item_no": n,
                           **{f.name: i.get(f.name) for f in PLAN_ITEMS.fields if f.name not in ("session_id", "item_no")}})
        touched.append(r["session_id"])
    store.write({"sessions": rows_s, "plan_items": rows_i})
    return "계획 저장\n" + "\n".join(session_text(store, store.find("sessions", session_id=t)[0]) for t in touched)


def _planned(store: Store, date_or_id: str) -> dict:
    xs = [s for s in store.rows("sessions") if date_or_id in (s["session_id"], s["date"])]
    if not xs:
        raise CoachError(f"{date_or_id}: 세션 없음")
    s = next((x for x in xs if x["status"] == "planned"), None)
    if not s:
        raise CoachError(f"{date_or_id}: 계획 상태가 아님 ({xs[0]['status']})")
    return s


def move_session(store: Store, today: str, date_or_id: str, to_date: str, reason: str | None = None) -> str:
    """A missed session stays as 'skipped' (it did not happen); a future one simply changes date."""
    s = _planned(store, date_or_id)
    if day(to_date) < day(today):
        raise CoachError(f"{to_date}: 지난 날짜로는 옮길 수 없음")
    busy = [x for x in store.rows("sessions") if x["date"] == to_date and x["status"] != "skipped"]
    if busy:
        raise CoachError(f"{to_date}에 이미 '{busy[0]['title'] or busy[0]['session_id']}'({busy[0]['status']})가 있음. "
                         "우선순위가 낮은 쪽을 먼저 옮기거나 건너뛸 것 (docs/principles/scheduling.md)")
    ids = {x["session_id"] for x in store.rows("sessions")}
    new_id, n = to_date, 2
    while new_id in ids:
        new_id, n = f"{to_date}-{n}", n + 1
    rows = [dict(x) for x in store.rows("sessions") if x["session_id"] != s["session_id"]]
    rows.append({**s, "session_id": new_id, "date": to_date})
    if s["date"] < today:
        why = "; ".join(x for x in (s["notes"], f"못 함{f' ({reason})' if reason else ''} → {to_date}로 옮김") if x)
        rows.append({**s, "status": "skipped", "notes": why})
    items = [{**i, "session_id": new_id} if i["session_id"] == s["session_id"] else i for i in store.rows("plan_items")]
    store.write({"sessions": rows, "plan_items": items})
    return f"{dlabel(s['date'])} → {dlabel(to_date)}\n" + session_text(store, store.find("sessions", session_id=new_id)[0])


def skip_session(store: Store, date_or_id: str, reason: str | None = None) -> str:
    s = _planned(store, date_or_id)
    note = "; ".join(x for x in (s["notes"], f"건너뜀{f': {reason}' if reason else ''}") if x)
    store.update("sessions", {"session_id": s["session_id"]}, {"status": "skipped", "notes": note})
    return f"{dlabel(s['date'])} {s['title'] or ''} 건너뜀으로 기록"


def deload(store: Store, today: str, start: str, end: str | None = None) -> str:
    """docs/principles/fatigue-deload.md: about half the sets, RPE ≤ 7. Main lifts are re-prescribed at that RPE."""
    end = end or (day(start) + timedelta(days=6)).isoformat()
    if day(start) < day(today) or day(end) < day(start):
        raise CoachError("디로드 기간은 오늘 이후여야 하고 끝이 시작보다 빠를 수 없음")
    target = [s for s in upcoming(store, today) if start <= s["date"] <= end and items_of(store, s["session_id"])
              and DELOAD_MARK not in (s["notes"] or "")]
    if not target:
        raise CoachError(f"{start}~{end}에 디로드로 바꿀 계획이 없음 (종목이 등록된 세션만, 이미 디로드면 제외)")
    ids = {s["session_id"] for s in target}
    items = []
    for i in store.rows("plan_items"):
        if i["session_id"] in ids and i["set_type"] != "warmup":
            i = {**i, "sets": math.ceil(i["sets"] / 2), "reps": i["reps"].rstrip("+"),
                 "rpe": min(i["rpe"], 7) if i["rpe"] is not None else 7,
                 "weight_kg": None if i["exercise_id"] in est.MAIN else i["weight_kg"]}
        items.append(i)
    rows = [{**s, "notes": "; ".join(x for x in (s["notes"], DELOAD_MARK) if x)} if s["session_id"] in ids else s
            for s in store.rows("sessions")]
    store.write({"sessions": rows, "plan_items": items})
    return f"디로드 적용 ({start}~{end}, 세트 절반·RPE 7 이하)\n" + "\n".join(
        session_text(store, store.find("sessions", session_id=s["session_id"])[0]) for s in target)


# ---------------------------------------------------------------- plan ↔ record
def target_for(store: Store, session_id: str, exercise_id: str, set_type: str) -> dict:
    """Planned target of a set being logged, so adherence works even if the assistant forgets `target`."""
    xs = [i for i in items_of(store, session_id) if i["exercise_id"] == exercise_id]
    item = next((i for i in xs if i["set_type"] == set_type), xs[0] if len(xs) == 1 and set_type != "warmup" else None)
    if not item:
        return {}
    w, _ = planned_weight(store, item, before=store.find("sessions", session_id=session_id)[0]["date"])
    return {"target_weight_kg": w, "target_reps": item["reps"], "target_rpe": item["rpe"]}


def deviations(rows: list[dict]) -> list[str]:
    out = []
    for r in rows:
        if r["set_type"] == "warmup":
            continue
        tag = f"{num(r['weight_kg'])}×{num(r['reps'])}" + (f"@{num(r['rpe'])}" if r["rpe"] is not None else "")
        if r["target_weight_kg"] and r["weight_kg"] and r["weight_kg"] > r["target_weight_kg"]:
            out.append(f"{tag}: 처방 {num(r['target_weight_kg'])}kg보다 무거움")
        if r["target_rpe"] is not None and r["rpe"] is not None and r["rpe"] > r["target_rpe"]:
            out.append(f"{tag}: RPE 상한 @{num(r['target_rpe'])} 초과")
        if r["target_reps"] and r["reps"] is not None and r["reps"] < low_reps(r["target_reps"]):
            out.append(f"{tag}: 목표 {r['target_reps']}회 미달")
    return list(dict.fromkeys(out))


def remaining(store: Store, session_id: str) -> list[str]:
    """Planned work with nothing logged yet. Top and backoff sets of one lift count separately."""
    done = {(s["exercise_id"], s["set_type"]) for s in store.find("sets", session_id=session_id)}
    names, out = _names(store), []
    for i in items_of(store, session_id):
        kind = {"top": "탑세트", "backoff": "백오프"}.get(i["set_type"])
        if (i["exercise_id"], i["set_type"]) in done or (not kind and any(e == i["exercise_id"] for e, _ in done)):
            continue
        out.append(names.get(i["exercise_id"], i["exercise_id"]) + (f" {kind}" if kind else ""))
    return list(dict.fromkeys(out))


# ---------------------------------------------------------------- onboarding
PROFILE_LABELS = {  # argument → line in templates/profile.md
    "experience": "운동 경력", "injuries": "부상·통증 이력",
    "goal": "목표 (근력/근비대/둘 다, 목표 기록, 기한)",
    "training_days": "주당 운동 가능 요일", "session_time": "세션당 가능 시간 / 평일·주말 차이",
    "increment": "바벨 최소 증량 (예: 2.5kg, 5kg)", "equipment": "사용 가능한 머신·덤벨",
    "avoid": "하지 말아 줬으면 하는 것",
}
REQUIRED = {"goal": "목표와 기한", "training_days": "운동 가능한 요일", "session_time": "세션당 시간",
            "experience": "운동 경력", "injuries": "부상·통증 이력(없으면 '없음')"}


def is_new(store: Store) -> bool:
    return not store.rows("sets") and "- 운동 경력:\n" in (store.doc("profile.md") or "")


def onboarding_missing(store: Store) -> list[str]:
    """Questions still open. Only meaningful while the profile keeps the template layout."""
    text = (store.doc("profile.md") or "") + "\n"
    miss = [label for k, label in REQUIRED.items() if f"- {PROFILE_LABELS[k]}:\n" in text]
    have = {s["exercise_id"] for s in store.rows("sets")}
    if not have & set(est.MAIN) and "- 현재 1RM 또는 최근 무거운 세트 (스쿼트 / 벤치 / 데드):\n" in text:
        miss.append("3대 최근 무거운 세트 (모르면 '모름')")
    return miss


def save_onboarding(store: Store, today: str, answers: dict[str, str | None], goal_type: str | None = None,
                    increment_kg: float | None = None, lifts: list[dict] | None = None, lifts_unknown: bool = False) -> str:
    text = store.doc("profile.md") or ""
    saved = []

    def put(label: str, value: str):
        nonlocal text
        value = " ".join(value.split())
        lines, hit = text.split("\n"), False
        for n, line in enumerate(lines):
            if line.startswith(f"- {label}:"):
                lines[n], hit = f"- {label}: {value} ({today})", True
                break
        text = "\n".join(lines) if hit else text.rstrip() + f"\n- {label}: {value} ({today})\n"
        saved.append(label.split(" (")[0])

    for k, v in answers.items():
        if v and v.strip():
            put(PROFILE_LABELS[k], v)
    if goal_type:
        text = "\n".join(f"- goal: {goal_type}" if l.startswith("- goal:") else l for l in text.split("\n"))
        saved.append("목표 유형")
    if increment_kg is not None:
        if not 0.5 <= increment_kg <= 20:
            raise CoachError("increment_kg는 0.5–20")
        put(PROFILE_LABELS["increment"], f"{increment_kg:g}kg")
        store.write({"exercises": [{**e, "increment_kg": increment_kg} if e["equipment"] == "바벨" else e
                                   for e in store.rows("exercises")]})
    new_sets, sessions = [], [dict(s) for s in store.rows("sessions")]
    for x in lifts or []:
        if x["lift"] not in est.MAIN:
            raise CoachError(f"lifts는 3대만: {x['lift']}")
        if x["reps"] > 1 and x.get("rpe") is None:
            raise CoachError(f"{x['lift']} {num(x['weight_kg'])}×{x['reps']}: 몇 개 더 할 수 있었는지 물어 rpe를 넣을 것 (한계였으면 10)")
        d = x.get("date") or (day(today) - timedelta(days=7)).isoformat()
        if day(d) > day(today):
            raise CoachError(f"{d}: 미래 날짜")
        row = {"date": d, "session_id": d, "exercise_id": x["lift"], "set_type": "top", "weight_kg": x["weight_kg"],
               "reps": x["reps"], "rpe": x.get("rpe") or 10, "note": "온보딩: 본인 보고" + ("" if x.get("date") else " (날짜 추정)")}
        same = [s for s in store.rows("sets") + new_sets if s["session_id"] == d and s["exercise_id"] == x["lift"]]
        if any((s["weight_kg"], s["reps"], s["rpe"]) == (row["weight_kg"], row["reps"], row["rpe"]) for s in same):
            continue
        if not any(s["session_id"] == d for s in sessions):
            sessions.append({"session_id": d, "date": d, "status": "done", "title": BASELINE_TITLE})
        new_sets.append({**row, "set_no": max((s["set_no"] for s in same), default=0) + 1})
    if new_sets:
        store.write({"sessions": sessions, "sets": store.rows("sets") + new_sets})
        put("현재 1RM 또는 최근 무거운 세트 (스쿼트 / 벤치 / 데드)",
            ", ".join(f"{x['lift']} {num(x['weight_kg'])}×{x['reps']}@{num(x.get('rpe') or 10)}" for x in lifts))
    elif lifts_unknown:
        put("현재 1RM 또는 최근 무거운 세트 (스쿼트 / 벤치 / 데드)", "모름 — 첫 주에 RPE로 찾기")
    if not saved:
        raise CoachError("저장할 답이 없음")
    store.put_doc("profile.md", text)
    out = [f"저장: {', '.join(dict.fromkeys(saved))}"]
    for lift in est.MAIN:
        if any(s["exercise_id"] == lift for s in new_sets):
            e = est.estimate(store.rows("sets"), lift)
            out.append(f"  {lift} e1RM 추정 {e.value:.0f}kg" if e.value else
                       f"  {lift}: 고반복 기록이라 기준으로 쓰지 않음. 첫 주에 1–5회 탑세트로 잡기")
    miss = onboarding_missing(store)
    out.append(f"아직 물을 것: {', '.join(miss)} (한 번에 2–3개씩)" if miss else
               "온보딩 완료. skills/plan-block/SKILL.md로 첫 블록을 짜고 plan_sessions로 첫 주를 등록할 것 "
               "(첫 블록은 탑세트 RPE 상한 −0.5)")
    return "\n".join(out)


# ---------------------------------------------------------------- what now?
def next_action(store: Store, today: str) -> str:
    acts: list[tuple[str, bool, str]] = []  # (code, message the user first?, detail)
    sessions = store.rows("sessions")
    if is_new(store):
        acts.append(("onboarding", True, "처음 온 사용자. 짧게 인사하고 skills/onboarding/SKILL.md 3단계부터. "
                     f"물을 것: {', '.join(onboarding_missing(store))}. 답은 save_onboarding으로 저장"))
        return _render(today, acts, [])

    since = (day(today) - timedelta(days=REPORT_DAYS)).isoformat()
    overdue = [s for s in sessions if s["status"] == "planned" and s["date"] < today]
    unreported = [s for s in overdue if s["date"] >= since]
    stale = [s for s in overdue if s["date"] < since]
    if unreported:
        last = unreported[-1]
        nudge = (day(today) - day(last["date"])).days <= NUDGE_DAYS
        acts.append(("ask_result", nudge, "결과를 모르는 세션: " + ", ".join(f"{dlabel(s['date'])} {s['title'] or ''}".strip() for s in unreported)
                     + ". 했으면 핵심 세트의 무게·횟수·RPE를 물어 log_sets, 못 했으면 adjust_plan(move 또는 skip)"))

    todays = [s for s in sessions if s["date"] == today]
    plan = next((s for s in todays if s["status"] == "planned"), None)
    done = next((s for s in todays if s["status"] == "done"), None)
    later = [s for s in upcoming(store, today) if s["date"] > today]
    if plan:
        acts.append(("train_today", True, "오늘 운동하는 날\n" + session_text(store, plan)))
    elif done:
        left = remaining(store, done["session_id"])
        no_rpe = [s for s in store.find("sets", session_id=done["session_id"])
                  if s["set_type"] in ("top", "backoff") and s["reps"] and s["rpe"] is None]
        if no_rpe:
            acts.append(("ask_rpe", False, f"오늘 핵심 세트 {len(no_rpe)}개에 RPE가 없음. 물어서 edit_set으로 채울 것"))
        if left:
            acts.append(("continue", False, f"오늘 세션 진행 중. 아직 기록 없는 종목: {', '.join(left)}"))
    if not plan and not later:
        miss = onboarding_missing(store)
        first = f"먼저 물을 것: {', '.join(miss)} (save_onboarding으로 저장). " if miss else ""
        acts.append(("plan_next", not done, first + "앞으로 잡힌 세션이 없음. 블록이 끝났으면 skills/plan-block, 진행 중이면 "
                     "블록 문서대로 다음 주를 plan_sessions로 등록"))
    if stale:
        acts.append(("tidy_up", False, f"일주일 넘게 결과를 모르는 세션 {len(stale)}개 ({stale[0]['date']}~). 한꺼번에 건너뜀 처리할지 물을 것"))
    if not plan and later:
        s = later[0]
        acts.append(("rest", False, f"{'오늘 운동 끝' if done else '쉬는 날'}. 다음은 {dlabel(s['date'])} {s['title'] or ''}".rstrip()))

    cautions = [f"통증: {p['area']} {p['severity'] or '?'}/10, {dlabel(p['date'])}부터. 먼저 상태를 물을 것" for p in active_pains(store)]
    last_done = max((s["date"] for s in sessions if s["status"] == "done" and s["date"] < today
                     and s["title"] != BASELINE_TITLE), default=None)
    if last_done and not done and (day(today) - day(last_done)).days >= LAYOFF_DAYS:
        cautions.append(f"마지막 운동이 {(day(today) - day(last_done)).days}일 전. 첫 세션은 탑세트 RPE를 0.5–1 낮출 것")
    if est.fatigue(store.rows("sets"), sessions).startswith("피로 신호: 있음"):
        cautions.append("피로 신호 있음. fatigue_check로 확인하고 필요하면 adjust_plan(deload)")
    return _render(today, acts, cautions)


def _render(today: str, acts: list[tuple[str, bool, str]], cautions: list[str]) -> str:
    out = [f"오늘: {today} ({WEEK[day(today).weekday()]})",
           f"먼저 연락: {'예' if any(a[1] for a in acts) else '아니오'}"]
    out += [f"\n할 일 {n}: {code}\n{detail}" for n, (code, _, detail) in enumerate(acts, 1)]
    if cautions:
        out.append("\n주의")
        out += [f"- {c}" for c in cautions]
    return "\n".join(out)

