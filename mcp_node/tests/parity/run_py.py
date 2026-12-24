"""Run tests/parity/scenarios.json on the Python code (scripts/wlcore) and write expected.json.
The TypeScript port must give the same text for every op (tests/parity.test.ts).

    python3 mcp_node/tests/parity/run_py.py [scenarios.json] [out.json] [--data <data folder>]

With --data, each scenario starts from a copy of that data folder instead of a fresh template user
(used to compare on real records locally; never write such output into the repo)."""
from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
sys.path.insert(0, str(REPO / "scripts"))
from wlcore import coach, service  # noqa: E402
from wlcore.store import Store  # noqa: E402

FL = ("weight_kg", "rpe", "increment_kg", "e1rm", "min_rpe", "step")


def floats(d: dict) -> dict:  # pydantic turns these into float, as the MCP layer would
    return {k: (float(v) if k in FL and isinstance(v, (int, float)) and not isinstance(v, bool) else v) for k, v in d.items()}


def set_in(t: list) -> dict:
    keys = ("weight_kg", "reps", "rpe", "set_type", "times", "target", "note")
    d = {"weight_kg": None, "reps": None, "rpe": None, "set_type": "work", "times": 1, "target": None, "note": None}
    d.update({k: v for k, v in zip(keys, t)})
    return floats(d)


def item_in(t: list) -> dict:
    keys = ("exercise_id", "sets", "reps", "rpe", "set_type", "weight_kg")
    d = {"exercise_id": None, "set_type": "work", "sets": 1, "reps": None, "rpe": None, "weight_kg": None, "note": None}
    d.update({k: v for k, v in zip(keys, t)})
    return floats(d)


def session_in(s: dict) -> dict:
    return {"date": s["date"], "title": s["title"], "items": [item_in(i) for i in s["items"]],
            "block": s.get("block"), "program_day": s.get("program_day"), "notes": s.get("notes")}


def lift_in(x: dict) -> dict:
    return floats({"lift": x["lift"], "weight_kg": x["weight_kg"], "reps": x["reps"], "rpe": x.get("rpe"), "date": x.get("date")})


def op(st: Store, name: str, a: dict):
    a = floats(a)
    if name == "log":
        return service.log_sets(st, a["date"], a["eid"], [set_in(s) for s in a["sets"]], a.get("session_title"), a.get("block"),
                                a.get("program_day"), a.get("allow_duplicate", False), a.get("today"))
    if name == "rows":
        return st.rows(a["table"])
    if name == "show":
        return service.get_session(st, a.get("date"))
    if name == "history":
        return service.exercise_history(st, a["eid"], a.get("limit", 30))
    if name == "edit":
        return service.edit_set(st, a["sid"], a["eid"], a["no"], a["changes"])
    if name == "delete":
        return service.delete_set(st, a["sid"], a["eid"], a["no"], a["confirm"])
    if name == "fatigue":
        return service.fatigue_check(st)
    if name == "adherence":
        return service.adherence_check(st, a.get("days", 28), a["as_of"])
    if name == "volume":
        return service.weekly_volume(st, a.get("weeks", 1), a.get("end"), a.get("min_rpe", 0))
    if name == "e1rm":
        return service.e1rm(st, a.get("lift"), a.get("all", False))
    if name == "prescribe":
        return service.prescribe(st, a["lift"], a["reps"], a["rpe"], a.get("step"))
    if name == "load":
        return service.load_from_e1rm(st, a["e1rm"], a["reps"], a["rpe"], a.get("step", 5.0))
    if name == "find":
        return service.find_exercise(st, a["text"])
    if name == "set_session":
        return service.set_session(st, a["id"], a.get("status"), a.get("notes"), a.get("title"), a.get("block"), a.get("program_day"))
    if name == "add_exercise":
        return service.add_exercise(st, floats(a["fields"]))
    if name == "plan":
        return coach.plan_sessions(st, a["today"], [session_in(s) for s in a["sessions"]], a.get("override_reason"))
    if name == "planned_weight":
        return list(coach.planned_weight(st, st.rows("plan_items")[a["index"]]))
    if name == "move":
        return coach.move_session(st, a["today"], a["id"], a["to"], a.get("reason"))
    if name == "skip":
        return coach.skip_session(st, a["id"], a.get("reason"))
    if name == "deload":
        return coach.deload(st, a["today"], a["start"], a.get("end"))
    if name == "pain":
        return coach.report_pain(st, a["today"], a["area"], a.get("severity"), a.get("exercises"), a.get("resolved", False), a.get("note"))
    if name == "onboard":
        answers = {k: a["answers"].get(k) for k in ("goal", "experience", "training_days", "session_time", "equipment", "injuries", "avoid")}
        return coach.save_onboarding(st, a["today"], answers, a.get("goal_type"), a.get("increment_kg"),
                                     [lift_in(x) for x in a.get("lifts") or []], a.get("lifts_unknown", False))
    if name == "next":
        return coach.next_action(st, a["today"])
    if name == "coaching_state":
        return service.coaching_state(st)
    if name == "doc":
        return st.doc(a["path"])
    if name == "get_doc":
        return service.get_doc(st, a.get("path", ""))
    if name == "update_doc":
        return service.update_doc(st, a["path"], a.get("content"), a.get("find"), a.get("replace"), a.get("allow_shrink", False))
    if name == "add":
        st.add(a["table"], a["rows"])
        return None
    if name == "missing":
        return coach.onboarding_missing(st)
    raise KeyError(name)


def run(scenarios: dict, data: Path | None) -> dict:
    out = {}
    for name, ops in scenarios.items():
        with tempfile.TemporaryDirectory() as d:
            if data:
                shutil.copytree(data, d, dirs_exist_ok=True, ignore=shutil.ignore_patterns(".git"))
            st = Store(data_dir=d, backend="csv")
            if not data:
                service.seed_from_templates(st)
            res = []
            for o, args in ops:
                try:
                    res.append(op(st, o, args))
                except ValueError as e:
                    res.append(f"ERR: {e}")
            out[name] = res
    return out


if __name__ == "__main__":
    args = [a for a in sys.argv[1:]]
    data = None
    if "--data" in args:
        i = args.index("--data")
        data = Path(args[i + 1])
        del args[i:i + 2]
    src = Path(args[0]) if args else HERE / "scenarios.json"
    dst = Path(args[1]) if len(args) > 1 else HERE / "expected.json"
    dst.write_text(json.dumps(run(json.loads(src.read_text(encoding="utf-8")), data), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {dst}")
