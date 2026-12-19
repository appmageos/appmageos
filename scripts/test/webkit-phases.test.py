import runpy
from pathlib import Path
import unittest

phase = runpy.run_path(str(Path(__file__).with_name("webkit-phases.py")))


class PhaseTest(unittest.TestCase):
    def test_interleaved_complete_blocks(self):
        rows = phase["plan"]()
        self.assertEqual(len(rows), 75)
        self.assertEqual(len(set(rows)), 75)
        for i in range(0, 75, 3):
            block = rows[i:i+3]
            self.assertEqual(len({r[:2] for r in block}), 1)
            self.assertEqual({r[2] for r in block}, {"stock", "1.4", "1.5"})
        for site in {r[1] for r in rows}:
            self.assertEqual(len({r[2] for r in rows[::3] if r[1] == site}), 3)

    def test_signed_intervals(self):
        timings = dict(responseEnd=100, interactive=220, dcl=240, dclEnd=260,
                       fcp=310, load=280, lcp=None)
        result = phase["intervals"](timings)
        self.assertEqual(result["responseEnd_dcl"], 140)
        self.assertEqual(result["fcp_dcl"], -70)
        self.assertEqual(result["dcl_load"], 40)
        self.assertIsNone(result["load_lcp"])

    def test_nested_work_clipped_to_window(self):
        spans = [(95, 261), (110, 252), (271, 360), (310, 315)]
        self.assertEqual(phase["coverage"](spans, 100, 300), 190)
        self.assertEqual(phase["coverage"]([], 100, 300), 0)
        self.assertEqual(phase["coverage"](spans, 200, 150), 0)


class VariantTest(unittest.TestCase):
    def test_mixed_or_missing_mapping_rejected(self):
        check = phase["check_mappings"]
        expected = {"webkit": (1, 42), "jsc": (1, 43)}
        rows = {"parent": expected, "web": expected, "network": expected}
        check(rows, expected)
        for invalid in (dict(rows, web={"webkit": (1, 11)}), {"parent": expected}):
            with self.assertRaises(ValueError):
                check(invalid, expected)

    def test_bad_target_rejected(self):
        for target in ("https://user:pw@site.test/", "http://site.test/", "https://site.test/?token=x"):
            with self.assertRaises(ValueError):
                phase["target_url"]("portal", target)


class TraceSummaryTest(unittest.TestCase):
    def test_fractional_roundoff_and_multiple_categories(self):
        self.assertTrue(phase["trace_viewport"]([1198, 685, 2.0000000298023224]))
        self.assertFalse(phase["trace_viewport"]([1198, 685, 2.1]))
        spans = phase["chrome_spans"]([
            dict(name="firstContentfulPaint", ts=1000, args=dict(frame="1"), pid=1, tid=1),
            dict(name="UpdateLayoutTree", ts=1200, dur=10, cat="blink,devtools.timeline",
                 ph="X", pid=1, tid=1)], "1")
        self.assertEqual(spans[-1][0], "UpdateLayoutTree")

    def test_chrome_keeps_main_frame_renderer_and_discards_payload(self):
        rows = [dict(name="firstContentfulPaint", ts=3000, pid=1, tid=2, args=dict(frame="main")),
                dict(name="Paint", ts=3800, dur=2500, pid=1, tid=2, ph="X", args=dict(secret=1)),
                dict(name="Paint", ts=3800, dur=2500, pid=1, tid=3, ph="X")]
        self.assertEqual(phase["chrome_spans"](rows, "main"),
                         [("FirstContentfulPaint", 3, 3), ("Paint", 3.8, 6.3)])

    def test_nested_intervals_and_pending_resources_are_disjoint(self):
        events = [("FirstContentfulPaint", 50, 50), ("FunctionCall", 50, 100),
                  ("Layout", 60, 85), ("RecalculateStyles", 62, 72), ("Paint", 99, 104)]
        timing = dict(fcp=20, load=100, resources=[dict(start=0, responseEnd=90, kind="script")])
        result = phase["after_paint"](events, timing)
        self.assertEqual([result[k] for k in ("style", "layout", "paint", "script", "pending", "other")],
                         [10, 15, 5, 24, 16, 10])
        with self.assertRaises(ValueError):
            phase["after_paint"](events + [events[0]], timing)

    def test_trace_schedule_pairs_every_site(self):
        plan = phase["trace_plan"]()
        self.assertEqual(len(plan), 50)
        for a, b in zip(plan[::2], plan[1::2]):
            self.assertEqual(a[:2], b[:2])
            self.assertEqual({a[2], b[2]}, {"chrome", "webkit"})

    def test_align_and_subtract_nested_rendering(self):
        events = [("FirstContentfulPaint", 90, 90), ("RenderingFrame", 90, 350),
                  ("EvaluateScript", 100, 266), ("RecalculateStyles", 110, 252)]
        timing = dict(fcp=80, dcl=300, load=400, resources=[
            dict(start=50, responseEnd=126), dict(start=100, responseEnd=140)])
        row = phase["summarize_trace"](events, timing)["fcp_dcl"]
        self.assertEqual(row, dict(span=220, render=142, script=24, resource=60, uncovered=44))


if __name__ == "__main__":
    unittest.main()
