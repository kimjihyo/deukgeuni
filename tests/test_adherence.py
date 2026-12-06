"""Plan adherence: deviations are reported; extra reps under the RPE cap are not."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

from wlcore.adherence import adherence  # noqa: E402
from wlcore.model import SETS, coerce  # noqa: E402

D = "barbell_deadlift"


def st(date, w, r, rpe, tw=None, tr=None, trp=None, kind="top", note=None):
    return coerce(SETS, {"date": date, "session_id": date, "exercise_id": D, "set_no": 1, "set_type": kind, "weight_kg": w,
                         "reps": r, "rpe": rpe, "target_weight_kg": tw, "target_reps": tr, "target_rpe": trp, "note": note})


class Adherence(unittest.TestCase):
    def test_heavier_and_over_cap_are_deviations(self):
        out = adherence([st("2026-12-06", 220, 1, 10, tw=215, tr="2+", trp=8.5)], [], as_of="2026-12-06")
        self.assertIn("처방 이탈 1개", out)
        self.assertIn("처방보다 무겁게: 1", out)
        self.assertIn("RPE 상한 초과: 1", out)
        self.assertIn("목표 횟수 미달: 1", out)

    def test_extra_reps_under_cap_is_not(self):
        out = adherence([st("2026-11-22", 200, 5, 8.5, tw=200, tr="3+", trp=8.5)], [], as_of="2026-11-22")
        self.assertIn("처방 이탈 0개", out)
        self.assertIn("이탈 없음", out)

    def test_missing_and_assumed_rpe_and_sessions(self):
        sets = [st("2026-12-01", 200, 3, None, kind="backoff"), st("2026-12-02", 200, 3, 8, kind="backoff", note="계획대로(사용자)")]
        sess = [{"date": "2026-11-30", "title": "벤치 헤비", "status": "skipped"},
                {"date": "2026-12-01", "title": "스쿼트 볼륨", "status": "planned"}]
        out = adherence(sets, sess, as_of="2026-12-06")
        self.assertIn("RPE 없는 세트 1개, '계획대로'로만 보고된 세트 1개", out)
        self.assertIn("건너뛴 세션: 1", out)
        self.assertIn("미보고 세션: 1", out)


if __name__ == "__main__":
    unittest.main()
