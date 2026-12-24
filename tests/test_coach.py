"""Planning, pain guard, onboarding, next action, and safe logging (wlcore/coach.py, service.log_sets).
Standard library only. Run: python3 -m unittest tests.test_coach -v"""
from __future__ import annotations

import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "scripts"))
from wlcore import coach, service  # noqa: E402
from wlcore.store import Store  # noqa: E402

SQ, BP, DL = "barbell_back_squat", "barbell_bench_press", "barbell_deadlift"
TODAY = "2026-12-24"  # Thursday


def item(eid, sets=1, reps="5", rpe=8, kind="work", kg=None):
    return {"exercise_id": eid, "set_type": kind, "sets": sets, "reps": reps, "rpe": rpe, "weight_kg": kg}


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.st = Store(data_dir=self._tmp.name)
        service.seed_from_templates(self.st)

    def log(self, date, eid, *sets, **kw):
        return service.log_sets(self.st, date, eid, [dict(zip(("weight_kg", "reps", "rpe", "set_type"), s)) for s in sets], **kw)

    def plan(self, date, *items, title="세션", **kw):
        return coach.plan_sessions(self.st, TODAY, [{"date": date, "title": title, "items": list(items)}], **kw)

    def next(self, today=TODAY):
        return coach.next_action(self.st, today)

    def codes(self, today=TODAY):
        return [line.split(": ")[1] for line in self.next(today).splitlines() if line.startswith("할 일")]


class Logging(Base):
    def test_repeat_is_refused_unless_confirmed(self):
        self.log(TODAY, SQ, (160, 4, 9, "top"))
        with self.assertRaisesRegex(service.ServiceError, "중복"):
            self.log(TODAY, SQ, (160, 4, 9, "top"))
        self.log(TODAY, SQ, (160, 4, 9, "top"), allow_duplicate=True)
        self.log(TODAY, SQ, (160, 4, 9.5, "top"))  # a different set is never blocked
        self.assertEqual([s["set_no"] for s in self.st.find("sets", exercise_id=SQ)], [1, 2, 3])

    def test_bad_set_saves_nothing(self):
        self.plan(TODAY, item(SQ, kg=100))
        with self.assertRaises(ValueError):
            self.log(TODAY, SQ, (100, 5, 8, "work"), (100, 5, 8.3, "work"))  # RPE not in 0.5 steps
        self.assertEqual(self.st.rows("sets"), [])
        self.assertEqual(self.st.rows("sessions")[0]["status"], "planned")

    def test_future_date_refused(self):
        with self.assertRaisesRegex(service.ServiceError, "미래"):
            self.log("2027-12-24", SQ, (100, 5, 8, "work"), today=TODAY)

    def test_target_comes_from_plan_and_deviation_is_reported(self):
        self.log("2026-12-17", SQ, (160, 3, 8, "top"))
        self.plan(TODAY, item(SQ, reps="3+", kind="top"), item(BP, 3, "5", 7))
        weight = coach.planned_weight(self.st, self.st.rows("plan_items")[0])[0]
        out = self.log(TODAY, SQ, (weight + 10, 3, 9.5, "top"))
        s = self.st.find("sets", session_id=TODAY)[0]
        self.assertEqual((s["target_weight_kg"], s["target_reps"], s["target_rpe"]), (weight, "3+", 8))
        self.assertIn(f"처방 {weight:g}kg보다 무거움", out)
        self.assertIn("RPE 상한 @8 초과", out)
        self.assertIn("남은 종목: 벤치프레스", out)

    def test_backoff_still_open_after_top_set(self):
        self.plan(TODAY, item(SQ, reps="3+", kind="top", kg=100), item(SQ, 3, "5", 7, kind="backoff", kg=90), item("leg_curl", 3, "12", kg=40))
        self.assertIn("남은 종목: 스쿼트 백오프, 레그컬", self.log(TODAY, SQ, (100, 3, 8, "top")))
        self.assertNotIn("스쿼트", self.log(TODAY, SQ, (90, 5, 7, "backoff")).split("남은 종목")[1])

    def test_on_plan_set_reports_no_deviation(self):
        self.plan(TODAY, item(BP, 3, "5", 8, kg=100))
        self.assertNotIn("처방과 다름", self.log(TODAY, BP, (100, 6, 8, "work")))  # extra rep under the cap is fine


class Planning(Base):
    def test_blank_main_weight_follows_latest_result(self):
        self.log("2026-12-10", SQ, (150, 3, 8, "top"))
        self.plan("2026-12-26", item(SQ, reps="3+", kind="top"))
        i = self.st.rows("plan_items")[0]
        before = coach.planned_weight(self.st, i)[0]
        self.log("2026-12-20", SQ, (170, 3, 8, "top"))
        self.assertIsNone(i["weight_kg"])
        self.assertGreater(coach.planned_weight(self.st, i)[0], before)

    def test_too_heavy_is_refused_without_reason(self):
        self.log("2026-12-17", SQ, (150, 3, 8, "top"))
        with self.assertRaisesRegex(coach.CoachError, "계산 무게"):
            self.plan("2026-12-26", item(SQ, reps="3", kg=175))
        self.assertEqual(self.st.rows("plan_items"), [])
        self.plan("2026-12-26", item(SQ, reps="3", kg=155))  # one increment is allowed
        self.plan("2026-12-26", item(SQ, reps="3", kg=175), override_reason="시합 전 감각")
        self.assertIn("시합 전 감각", self.st.rows("sessions")[-1]["notes"])

    def test_accessory_jump_is_refused(self):
        self.log("2026-12-17", "leg_press", (150, 10, 8, "work"))
        with self.assertRaisesRegex(coach.CoachError, "10%"):
            self.plan("2026-12-26", item("leg_press", 3, "10", kg=200))
        self.plan("2026-12-26", item("leg_press", 3, "10", kg=155))

    def test_all_or_nothing_across_sessions(self):
        with self.assertRaises(coach.CoachError):
            coach.plan_sessions(self.st, TODAY, [{"date": "2026-12-26", "title": "a", "items": [item(BP, kg=60)]},
                                                 {"date": "2026-12-27", "title": "b", "items": [item("nope")]}])
        self.assertEqual(self.st.rows("sessions"), [])

    def test_done_day_and_past_are_protected(self):
        self.log(TODAY, SQ, (100, 5, 8, "work"))
        with self.assertRaisesRegex(coach.CoachError, "이미 운동 기록"):
            self.plan(TODAY, item(BP, kg=60))
        with self.assertRaisesRegex(coach.CoachError, "지난 날짜"):
            self.plan("2026-12-20", item(BP, kg=60))

    def test_move_missed_session_keeps_history(self):
        coach.plan_sessions(self.st, "2026-12-20", [{"date": "2026-12-23", "title": "벤치", "items": [item(BP, 3, kg=60)]}])
        coach.move_session(self.st, TODAY, "2026-12-23", "2026-12-25", "야근")
        old, new = self.st.rows("sessions")
        self.assertEqual((old["status"], new["status"], new["date"]), ("skipped", "planned", "2026-12-25"))
        self.assertIn("야근", old["notes"])
        self.assertEqual([i["session_id"] for i in self.st.rows("plan_items")], ["2026-12-25"])

    def test_move_future_session_just_moves_and_refuses_busy_day(self):
        self.plan("2026-12-26", item(BP, kg=60))
        self.plan("2026-12-27", item(DL, kg=100))
        with self.assertRaisesRegex(coach.CoachError, "이미"):
            coach.move_session(self.st, TODAY, "2026-12-26", "2026-12-27")
        coach.move_session(self.st, TODAY, "2026-12-26", "2026-12-28")
        self.assertEqual([s["date"] for s in self.st.rows("sessions")], ["2026-12-27", "2026-12-28"])

    def test_deload_halves_sets_once(self):
        self.log("2026-12-17", SQ, (150, 3, 8, "top"))
        self.plan("2026-12-26", item(SQ, 5, "3+", 8.5, kg=150), item("leg_curl", 3, "12", 9, kg=40))
        coach.deload(self.st, TODAY, TODAY)
        a, b = self.st.rows("plan_items")
        self.assertEqual((a["sets"], a["reps"], a["rpe"], a["weight_kg"]), (3, "3", 7, None))
        self.assertEqual((b["sets"], b["rpe"], b["weight_kg"]), (2, 7, 40))
        self.assertLess(coach.planned_weight(self.st, a)[0], 150)
        with self.assertRaises(coach.CoachError):
            coach.deload(self.st, TODAY, TODAY)


class Pain(Base):
    def test_active_pain_stops_increases_even_with_reason_then_resolves(self):
        self.log("2026-12-17", BP, (100, 3, 7, "top"))
        self.assertIn("전문가", coach.report_pain(self.st, "2026-12-10", "어깨", 4, [BP]) + coach.report_pain(self.st, TODAY, "어깨", 4))
        with self.assertRaisesRegex(coach.CoachError, "통증"):
            self.plan("2026-12-26", item(BP, reps="3", kg=105), override_reason="하고 싶음")
        self.plan("2026-12-26", item(BP, reps="1", rpe=9))
        i = self.st.rows("plan_items")[0]
        self.assertEqual(coach.planned_weight(self.st, i)[0], 100)
        self.assertIn("통증: 어깨", self.next())
        coach.report_pain(self.st, TODAY, "어깨", resolved=True)
        self.assertGreater(coach.planned_weight(self.st, i)[0], 100)

    def test_severe_pain_blocks_the_exercise(self):
        self.assertIn("전문가", coach.report_pain(self.st, TODAY, "허리", 8, [DL]))
        with self.assertRaisesRegex(coach.CoachError, "전문가"):
            self.plan("2026-12-26", item(DL, kg=60))

    def test_needs_severity_and_known_exercise(self):
        with self.assertRaises(coach.CoachError):
            coach.report_pain(self.st, TODAY, "무릎")
        with self.assertRaises(coach.CoachError):
            coach.report_pain(self.st, TODAY, "무릎", 3, ["nope"])


class Onboarding(Base):
    def test_partial_answers_then_complete(self):
        self.assertEqual(self.codes(), ["onboarding"])
        out = coach.save_onboarding(self.st, TODAY, {"goal": "6월까지 3대 500", "training_days": "월수금"})
        self.assertIn("아직 물을 것", out)
        out = coach.save_onboarding(self.st, TODAY, {"experience": "3년", "session_time": "70분", "injuries": "없음"},
                                    increment_kg=2.5, lifts=[{"lift": SQ, "weight_kg": 140, "reps": 1}, {"lift": BP, "weight_kg": 90, "reps": 3, "rpe": 9}])
        self.assertIn("온보딩 완료", out)
        self.assertIn(f"{SQ} e1RM 추정 140", out)
        self.assertIn("- 운동 경력: 3년 (2026-12-24)", self.st.doc("profile.md"))
        self.assertEqual(coach.step_of(self.st, SQ), 2.5)
        self.assertEqual(self.codes(), ["plan_next"])
        self.assertNotIn("마지막 운동", self.next("2027-01-10"))  # the self-reported baseline is not a workout
        self.plan("2026-12-26", item(SQ, reps="3+", rpe=7.5, kind="top"))
        self.assertEqual(self.codes(), ["rest"])

    def test_same_lifts_twice_do_not_duplicate(self):
        for _ in range(2):
            coach.save_onboarding(self.st, TODAY, {"goal": "x"}, lifts=[{"lift": SQ, "weight_kg": 140, "reps": 1}])
        self.assertEqual(len(self.st.rows("sets")), 1)

    def test_reps_without_rpe_must_be_asked(self):
        with self.assertRaisesRegex(coach.CoachError, "rpe"):
            coach.save_onboarding(self.st, TODAY, {}, lifts=[{"lift": SQ, "weight_kg": 140, "reps": 3}])

    def test_unknown_lifts(self):
        coach.save_onboarding(self.st, TODAY, {k: "x" for k in coach.REQUIRED}, lifts_unknown=True)
        self.assertEqual(coach.onboarding_missing(self.st), [])


class NextAction(Base):
    def setUp(self):
        super().setUp()
        self.log("2026-12-17", SQ, (150, 3, 8, "top"))

    def test_training_day_shows_weights_and_unreported_comes_first(self):
        coach.plan_sessions(self.st, "2026-12-20", [{"date": "2026-12-23", "title": "벤치 볼륨", "items": [item(BP, kg=80)]}])
        self.plan(TODAY, item(SQ, reps="3+", kind="top"), title="스쿼트 헤비")
        out = self.next()
        self.assertEqual(self.codes(), ["ask_result", "train_today"])
        self.assertIn("먼저 연락: 예", out)
        self.assertIn("벤치 볼륨", out)
        self.assertIn("스쿼트 탑 150kg × 3+회 × 1세트 @8", out)

    def test_rest_day_and_finished_day_do_not_nudge(self):
        self.plan("2026-12-26", item(BP, kg=80), title="벤치")
        self.assertIn("먼저 연락: 아니오", self.next())
        self.log(TODAY, "leg_curl", (40, 12, 8, "work"))
        out = self.next()
        self.assertEqual(self.codes(), ["rest"])
        self.assertIn("오늘 운동 끝", out)
        self.assertIn("먼저 연락: 아니오", out)

    def test_old_unreported_stops_nudging(self):
        coach.plan_sessions(self.st, "2026-12-10", [{"date": "2026-12-19", "title": "a", "items": [item(BP, kg=80)]}])
        self.plan("2026-12-26", item(BP, kg=80))
        self.assertEqual(self.codes(), ["ask_result", "rest"])
        self.assertIn("먼저 연락: 아니오", self.next())
        self.assertIn("tidy_up", self.codes("2026-12-30"))

    def test_in_progress_missing_rpe_and_layoff(self):
        self.plan(TODAY, item(SQ, kind="top"), item(BP, kg=80))
        self.log(TODAY, SQ, (140, 5, None, "top"))
        self.assertEqual(self.codes()[:2], ["ask_rpe", "continue"])
        self.assertIn("마지막 운동이 9일 전", self.next("2027-01-02"))

    def test_session_without_items_points_to_block_document(self):
        self.st.add("sessions", [{"session_id": TODAY, "date": TODAY, "status": "planned", "title": "테스트", "notes": "3대 1RM"}])
        out = self.next()
        self.assertIn("3대 1RM", out)
        self.assertIn("블록 문서", out)


class Documents(Base):
    def test_partial_edit_and_shrink_guard(self):
        service.update_doc(self.st, "status.md", find="**현재 블록**: (없음", replace="**현재 블록**: C (없음")
        self.assertIn("현재 블록**: C", self.st.doc("status.md"))
        with self.assertRaisesRegex(service.ServiceError, "번 나옴"):
            service.update_doc(self.st, "status.md", find="##", replace="#")
        with self.assertRaisesRegex(service.ServiceError, "줄어"):
            service.update_doc(self.st, "profile.md", content="- 스쿼트 150")
        service.update_doc(self.st, "profile.md", content="- 스쿼트 150", allow_shrink=True)


class OutputCapture(unittest.TestCase):
    def test_parallel_commands_keep_their_own_output(self):
        """Regression: redirect_stdout is process-wide, so concurrent users could read each other's output."""
        gate, got = threading.Barrier(2), {}

        def work(name):
            def fn():
                for _ in range(50):
                    gate.wait()
                    print(name)
            got[name] = service._captured(fn)[1].split()
        ts = [threading.Thread(target=work, args=(n,)) for n in ("A", "B")]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(got, {"A": ["A"] * 50, "B": ["B"] * 50})


if __name__ == "__main__":
    unittest.main()
