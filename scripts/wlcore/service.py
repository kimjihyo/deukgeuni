"""Coaching operations on one user's Store — shared by every runtime (CLI agents, Telegram bot, MCP server).

Each function takes a Store (already scoped to one user) and returns plain text the model can read.
Writes go through Store, so they are validated before saving. Standard library only.
"""
from __future__ import annotations

import contextvars
import io
import re
import shlex
import sys
from pathlib import Path

from . import coach
from .model import SETS, coerce
from .store import ROOT, Store

KNOWLEDGE_ROOTS = ("AGENTS.md", "docs/", "skills/")
BLOCKED_WL = {"import", "export", "backends"}  # storage admin / server files: never for a model
TARGET = re.compile(r"^(?P<w>-?\d+(?:\.\d+)?)?x(?P<r>\d+(?:\+|-\d+)?)(?:@(?P<rpe>\d+(?:\.\d+)?))?$")


class ServiceError(ValueError):
    pass


# ---------------------------------------------------------------- generic CLI bridge
_capture: contextvars.ContextVar = contextvars.ContextVar("wl_capture", default=None)


class _Router(io.TextIOBase):
    """Stands in for sys.stdout/stderr. While a call is capturing, its own prints go to its own buffer.
    contextlib.redirect_stdout swaps the stream for the whole process, so two users' commands running in
    different threads could end up in each other's output."""

    def __init__(self, real):
        self.real = real

    def write(self, s):
        buf = _capture.get()
        return (self.real if buf is None else buf).write(s)

    def flush(self):
        self.real.flush()

    def __getattr__(self, name):
        return getattr(self.real, name)


def _captured(fn) -> tuple[int, str]:
    for name in ("stdout", "stderr"):
        if not isinstance(getattr(sys, name), _Router):
            setattr(sys, name, _Router(getattr(sys, name)))
    buf = io.StringIO()
    token = _capture.set(buf)
    try:
        code = fn()
    except SystemExit as e:  # argparse errors and validation failures
        code = e.code if isinstance(e.code, int) else 1
        if e.code and not isinstance(e.code, int):
            buf.write(str(e.code))
    finally:
        _capture.reset(token)
    return code or 0, buf.getvalue()


def run_wl(store: Store, argv: list[str] | str) -> str:
    """Run a wl.py command in-process against this store. Returns its output; '[실패 n] …' on error."""
    import wl  # scripts/ must be on sys.path (callers ensure it)
    if isinstance(argv, str):
        try:
            argv = shlex.split(argv)
        except ValueError as e:
            return f"인자 해석 실패: {e}"
    if not argv:
        return "args가 비었음"
    if argv[0] in BLOCKED_WL or "--backend" in argv:
        return f"'{argv[0]}'는 이 환경에서 쓸 수 없는 명령"
    code, text = _captured(lambda: wl.main(argv, store=store))
    text = text.strip() or "(출력 없음)"
    return text if code == 0 else f"[실패 {code}] {text}"


def _ok(text: str) -> str:
    if text.startswith("[실패"):
        raise ServiceError(text)
    return text


# ---------------------------------------------------------------- knowledge (repo docs, read-only)
def read_knowledge(path: str = "") -> str:
    path = (path or "").strip()
    if not path:
        files = [str(p.relative_to(ROOT)) for root in KNOWLEDGE_ROOTS
                 for p in ([ROOT / root] if root.endswith(".md") else sorted((ROOT / root).rglob("*.md")))]
        return "\n".join(files)
    p = (ROOT / path).resolve()
    rel = str(p.relative_to(ROOT)) if p.is_relative_to(ROOT) else ""
    if not rel or not any(rel == r or rel.startswith(r) for r in KNOWLEDGE_ROOTS) or p.suffix != ".md" or not p.exists():
        raise ServiceError(f"읽을 수 없는 경로: {path} (목록은 path를 비워서 요청)")
    return p.read_text(encoding="utf-8")


def knowledge_files() -> list[str]:
    return read_knowledge("").splitlines()


def skills() -> list[tuple[str, str]]:
    out = []
    for p in sorted((ROOT / "skills").glob("*/SKILL.md")):
        fm = p.read_text(encoding="utf-8").split("---")[1]
        name = re.search(r"^name:\s*(.+)$", fm, re.M).group(1).strip().strip('"')
        desc = re.search(r"^description:\s*(.+)$", fm, re.M).group(1).strip().strip('"')
        out.append((name, desc))
    return out


# ---------------------------------------------------------------- user documents
def get_doc(store: Store, path: str = "") -> str:
    if not (path or "").strip():
        return "\n".join(store.docs()) or "(문서 없음)"
    text = store.doc(path)
    if text is None:
        raise ServiceError(f"문서 없음: {path}")
    return text


def put_doc(store: Store, path: str, content: str) -> str:
    store.put_doc(path, content)
    return f"{path} 저장됨 ({len(content)}자)"


def update_doc(store: Store, path: str, content: str | None = None, find: str | None = None, replace: str | None = None,
               allow_shrink: bool = False) -> str:
    """Replace one passage (find → replace), or the whole document (content). A rewrite that would drop
    more than half of an existing document must be confirmed: models tend to send back only the part they changed."""
    old = store.doc(path)
    if find is not None:
        if content is not None or replace is None:
            raise ServiceError("부분 수정은 find와 replace만, 전체 저장은 content만 넣을 것")
        n = (old or "").count(find) if find else 0
        if n != 1:
            raise ServiceError(f"{path}에서 find 문구가 {n}번 나옴. 정확히 한 번 나오는 문구로 다시 (get_doc으로 확인)")
        store.put_doc(path, old.replace(find, replace))
        return f"{path} 수정됨"
    if content is None:
        raise ServiceError("content 또는 find·replace가 필요")
    if old and len(old) > 400 and len(content) < len(old) / 2 and not allow_shrink:
        raise ServiceError(f"{path}가 {len(old)}자에서 {len(content)}자로 줄어 내용이 사라질 수 있음. 일부만 고치려면 find·replace, "
                           "의도한 정리면 allow_shrink=true")
    return put_doc(store, path, content)


def current_block_path(store: Store) -> str | None:
    status = store.doc("status.md") or ""
    m = re.search(r"blocks/[A-Za-z0-9_.-]+\.md", status)
    if m and store.doc(m.group(0)) is not None:
        return m.group(0)
    blocks = [d for d in store.docs() if d.startswith("blocks/") and "template" not in d]
    return blocks[-1] if blocks else None


def coaching_state(store: Store) -> str:
    parts = []
    for path in ("profile.md", "status.md"):
        parts.append(f"===== {path} =====\n{store.doc(path) or '(없음)'}")
    b = current_block_path(store)
    parts.append(f"===== {b or '현재 블록'} =====\n{store.doc(b) if b else '(블록 없음)'}")
    return "\n\n".join(parts)


# ---------------------------------------------------------------- records: write
def _parse_target(text: str) -> dict:
    m = TARGET.match(str(text).replace("×", "x").replace("X", "x").replace(" ", ""))
    if not m:
        raise ServiceError(f"target '{text}': '무게x횟수@RPE' 형식이어야 함 (예: 160x3+@8)")
    return {"target_weight_kg": m["w"], "target_reps": m["r"], "target_rpe": m["rpe"]}


def log_sets(store: Store, date: str, exercise_id: str, sets: list[dict], session_title: str | None = None,
             block: str | None = None, program_day: str | None = None, allow_duplicate: bool = False,
             today: str | None = None) -> str:
    """sets: [{weight_kg, reps, rpe?, set_type?='work', times?=1, target?: '160x3+@8', note?}]
    Failed attempt: reps=0 and no rpe. Saved all together or not at all. Targets default to the plan."""
    d = coach.day(date).isoformat()
    if today and d > today:
        raise ServiceError(f"{d}는 미래 날짜 (오늘 {today}). 계획이면 plan_sessions를 쓸 것")
    if not store.find("exercises", exercise_id=exercise_id):
        raise ServiceError(f"운동 '{exercise_id}' 없음 — find_exercise로 찾거나 add_exercise로 추가")
    if not sets:
        raise ServiceError("sets가 비었음")
    sessions = [dict(s) for s in store.rows("sessions")]
    same_day = [s for s in sessions if s["date"] == d]
    if same_day:
        cur = next((x for x in same_day if x["status"] == "planned"), same_day[-1])
        note = f"세션 {cur['session_id']}에 추가" if cur["status"] == "done" else f"세션 {cur['session_id']} → done"
        cur["status"] = "done"
    else:
        cur = {"session_id": d, "date": d, "title": session_title, "status": "done", "block": block, "program_day": program_day}
        sessions.append(cur)
        note = f"세션 {d} 새로 만듦"
    sid = cur["session_id"]
    existing = store.find("sets", session_id=sid, exercise_id=exercise_id)
    no, new = max((r["set_no"] for r in existing), default=0), []
    for s in sets:
        kind = s.get("set_type") or "work"
        if s["reps"] == 0 and s.get("rpe") is not None:
            raise ServiceError("실패 세트(0회)는 rpe를 비우고 note에 이유를 적을 것")
        if s.get("target"):
            target = _parse_target(s["target"])
        else:
            target = coach.target_for(store, sid, exercise_id, kind) if same_day else {}
        for n in range(int(s.get("times") or 1)):
            no += 1
            new.append(coerce(SETS, {"date": d, "session_id": sid, "exercise_id": exercise_id, "set_no": no, "set_type": kind,
                                     "weight_kg": s.get("weight_kg"), "reps": s["reps"], "rpe": s.get("rpe"),
                                     "note": s.get("note") if n == 0 else None, **target}))

    def sig(r):
        return r["set_type"], r["weight_kg"], r["reps"], r["rpe"]
    old_sig, new_sig = [sig(r) for r in existing], [sig(r) for r in new]
    if not allow_duplicate and any(old_sig[i:i + len(new)] == new_sig for i in range(len(old_sig) - len(new) + 1)):
        raise ServiceError(f"[중복?] {d} {exercise_id}에 똑같은 세트가 이미 있음. 같은 보고를 다시 보낸 거면 그대로 두고, "
                           "실제로 더 한 세트면 allow_duplicate=true로 다시 호출")
    store.write({"sessions": sessions, "sets": store.rows("sets") + new})
    lines = [note, f"{exercise_id}: 세트 {new[0]['set_no']}–{no} 추가 ({len(new)}개)", run_wl(store, ["show", sid])]
    dev = coach.deviations(new)
    if dev:
        lines.append("처방과 다름: " + " / ".join(dev))
    left = coach.remaining(store, sid)
    if left:
        lines.append("남은 종목: " + ", ".join(left))
    return "\n".join(lines)


def edit_set(store: Store, session_id: str, exercise_id: str, set_no: int, changes: dict) -> str:
    allowed = {f.name for f in SETS.fields} - {"date", "session_id", "exercise_id", "set_no"}
    bad = set(changes) - allowed
    if bad:
        raise ServiceError(f"바꿀 수 없는 필드: {sorted(bad)}")
    before = store.find("sets", session_id=session_id, exercise_id=exercise_id, set_no=set_no)
    if not before:
        raise ServiceError("해당 세트 없음")
    store.update("sets", {"session_id": session_id, "exercise_id": exercise_id, "set_no": set_no}, changes)
    after = store.find("sets", session_id=session_id, exercise_id=exercise_id, set_no=set_no)[0]
    diff = ", ".join(f"{k}: {before[0][k]} → {after[k]}" for k in changes)
    return f"수정: {session_id} {exercise_id} #{set_no} ({diff})"


def delete_set(store: Store, session_id: str, exercise_id: str, set_no: int, confirm: bool) -> str:
    if not confirm:
        raise ServiceError("삭제는 사용자 확인을 받은 뒤 confirm=true로 다시 호출")
    n = store.delete("sets", {"session_id": session_id, "exercise_id": exercise_id, "set_no": set_no})
    return f"{n}행 삭제" if n else "해당 세트 없음"


def set_session(store: Store, date_or_id: str, status: str | None = None, notes: str | None = None,
                title: str | None = None, block: str | None = None, program_day: str | None = None,
                create: bool = True) -> str:
    changes = {k: v for k, v in {"status": status, "notes": notes, "title": title, "block": block,
                                 "program_day": program_day}.items() if v is not None}
    if store.find("sessions", session_id=date_or_id):
        store.update("sessions", {"session_id": date_or_id}, changes)
        return f"세션 {date_or_id} 수정: {changes}"
    if not create:
        raise ServiceError(f"세션 {date_or_id} 없음")
    argv = ["session", "add", date_or_id, "--status", status or "planned"]
    for flag, v in (("--title", title), ("--block", block), ("--day", program_day), ("--notes", notes)):
        if v:
            argv += [flag, v]
    return _ok(run_wl(store, argv))


def add_exercise(store: Store, fields: dict) -> str:
    store.add("exercises", [fields])
    return f"운동 추가: {fields.get('exercise_id')}"


# ---------------------------------------------------------------- records: read / compute
def find_exercise(store: Store, text: str) -> str:
    return run_wl(store, ["find", text]) if text.strip() else run_wl(store, ["query", "exercises"])


def get_session(store: Store, date: str | None = None) -> str:
    return run_wl(store, ["show"] + ([date] if date else []))


def exercise_history(store: Store, exercise_id: str, limit: int = 30) -> str:
    rows = store.find("sets", exercise_id=exercise_id)[-limit:]
    if not rows:
        return f"{exercise_id}: 기록 없음"
    def f(v):
        return "" if v is None else (f"{v:g}" if isinstance(v, float) else str(v))
    return "\n".join(f"{r['date']} #{r['set_no']} {r['set_type']} {f(r['weight_kg']) or '?'}x{f(r['reps'])}"
                     + (f"@{f(r['rpe'])}" if r['rpe'] is not None else "") + (f" — {r['note']}" if r['note'] else "")
                     for r in rows)


def e1rm(store: Store, lift: str | None = None, all_history: bool = False) -> str:
    return run_wl(store, ["e1rm"] + (["--lift", lift] if lift else []) + (["--all"] if all_history else []))


def prescribe(store: Store, lift: str, reps: int, rpe: float, step: float | None = None) -> str:
    """Main lifts: weight from the top-set estimate + personal calibration (see wlcore/estimate.py)."""
    from . import estimate as est
    return est.prescribe(store.rows("sets"), lift, int(reps), rpe, step or coach.step_of(store, lift))


def load_from_e1rm(store: Store, e1rm_kg: float, reps: float, rpe: float, step: float = 5) -> str:
    return run_wl(store, ["load", f"{e1rm_kg:g}", f"{reps:g}", f"{rpe:g}", "--step", f"{step:g}"])


def strength_estimate(store: Store, lift: str | None = None) -> str:
    return run_wl(store, ["estimate"] + (["--lift", lift] if lift else []))


def adherence_check(store: Store, days: int = 28, as_of: str | None = None) -> str:
    from .adherence import adherence
    return adherence(store.rows("sets"), store.rows("sessions"), as_of, days)


def fatigue_check(store: Store) -> str:
    from . import estimate as est
    return est.fatigue(store.rows("sets"), store.rows("sessions"))


def weekly_volume(store: Store, weeks: int = 1, end: str | None = None, min_rpe: float = 0) -> str:
    return run_wl(store, ["volume", "--weeks", str(weeks)] + (["--end", end] if end else []) +
                  (["--min-rpe", f"{min_rpe:g}"] if min_rpe else []))


def check(store: Store) -> str:
    return run_wl(store, ["check"])


# ---------------------------------------------------------------- new users
def seed_from_templates(store: Store) -> bool:
    """Give an empty user the default exercise dictionary and profile/status forms."""
    if store.rows("exercises") or store.docs():
        return False
    tpl = Store(data_dir=ROOT / "templates", backend="csv")
    store.replace_all(tpl.all())
    for d in tpl.docs():
        store.put_doc(d, tpl.doc(d))
    return True


def _path(p: str | Path) -> Path:  # pragma: no cover
    return Path(p)
