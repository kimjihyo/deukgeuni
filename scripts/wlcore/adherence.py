"""Plan adherence: where the lifter departed from the prescription. Facts only, no tone.

The coach uses this to give feedback on deviations instead of accepting them silently
(AGENTS.md principle 1). Extra reps within an "N+ @RPE" top set are NOT a deviation."""
from __future__ import annotations

from datetime import date, timedelta

from .estimate import MAIN

ASSUMED = "계획대로"  # note marker for sets the lifter reported only as "did it as planned"


def _min_reps(t: str | None) -> int | None:
    if not t:
        return None
    head = str(t).replace("+", "").split("-")[0].strip()
    return int(head) if head.isdigit() else None


def adherence(sets: list[dict], sessions: list[dict], as_of: str | None = None, days: int = 28) -> str:
    last = as_of or date.today().isoformat()
    since = (date.fromisoformat(last) - timedelta(days=days)).isoformat()
    xs = [s for s in sets if since <= s["date"] <= last and s["set_type"] != "warmup"]
    heavier, over_rpe, short, no_rpe, assumed = [], [], [], [], []
    for s in xs:
        tag = f"{s['date']} {s['exercise_id']} {s['weight_kg'] or ''}x{s['reps']}" + (f"@{s['rpe']:g}" if s["rpe"] is not None else "")
        tw, tr = s["target_weight_kg"], s["target_rpe"]
        if tw and s["weight_kg"] and s["weight_kg"] > tw:
            heavier.append(f"{tag} (처방 {tw:g}kg)")
        if tr is not None and s["rpe"] is not None and s["rpe"] > tr:
            over_rpe.append(f"{tag} (상한 @{tr:g})")
        mr = _min_reps(s["target_reps"])
        if mr and s["reps"] is not None and s["reps"] < mr:
            short.append(f"{tag} (목표 {s['target_reps']}회)")
        if s["rpe"] is None and s["reps"] != 0:  # 0 reps = failed attempt (no RPE by convention); None = reps unknown
            no_rpe.append(tag)
        elif s["note"] and ASSUMED in s["note"]:
            assumed.append(tag)
    ss = [x for x in sessions if since <= x["date"] <= last]
    skipped = [f"{x['date']} {x['title']}" for x in ss if x["status"] == "skipped"]
    unreported = [f"{x['date']} {x['title']}" for x in ss if x["status"] == "planned" and x["date"] < last]
    done = sum(x["status"] == "done" for x in ss)
    tops = [s for s in xs if s["set_type"] == "top" and s["exercise_id"] in MAIN]
    top_dev = sum(1 for s in tops if (s["target_weight_kg"] and s["weight_kg"] and s["weight_kg"] > s["target_weight_kg"])
                  or (s["target_rpe"] is not None and s["rpe"] is not None and s["rpe"] > s["target_rpe"]))

    out = [f"계획 이행 ({since} ~ {last})",
           f"  세션: 완료 {done} / 건너뜀 {len(skipped)} / 미보고 {len(unreported)}",
           f"  3대 탑세트: {len(tops)}개 중 처방 이탈 {top_dev}개 (무게 초과 또는 RPE 상한 초과)",
           f"  RPE 없는 세트 {len(no_rpe)}개, '계획대로'로만 보고된 세트 {len(assumed)}개 (RPE·횟수가 추정값)"]

    def block(title, items, n=6):
        if items:
            out.append(f"- {title} {len(items)}")
            out.extend(f"    {i}" for i in items[-n:])
    block("처방보다 무겁게:", heavier)
    block("RPE 상한 초과:", over_rpe)
    block("목표 횟수 미달:", short)
    block("건너뛴 세션:", skipped)
    block("미보고 세션:", unreported)
    if not (heavier or over_rpe or short or skipped or unreported):
        out.append("이탈 없음")
    return "\n".join(out)
