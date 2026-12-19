import json
from pathlib import Path
import runpy
import unittest

class TraceTest(unittest.TestCase):
    def test_nested_trace_sanitized(self):
        module = runpy.run_path(str(Path(__file__).with_name("webkit-timeline.py")))
        record = {"type": "EvaluateScript", "startTime": 1.0, "endTime": 1.166,
                  "data": {"url": "https://secret.invalid/?password=x"},
                  "children": [{"type": "RecalculateStyles", "startTime": 1.01, "endTime": 1.152}]}
        output = list(module["spans"](record))
        self.assertEqual(output, [("EvaluateScript", 1000, 1166), ("RecalculateStyles", 1010, 1152)])
        self.assertNotIn("secret", json.dumps(output))


class PaintingTest(unittest.TestCase):
    def test_order_and_distinct_environment(self):
        module = runpy.run_path(str(Path(__file__).with_name("webkit-paint.py")))
        plan = module["plan"]()
        self.assertEqual(len(set(plan)), 30)
        for i in range(0, 30, 2):
            a, b = plan[i:i+2]
            self.assertEqual(a[:2], b[:2])
            self.assertEqual({a[2], b[2]}, {0, 2})
            if i >= 6:
                self.assertNotEqual(a[2], plan[i-6][2])

if __name__ == "__main__":
    unittest.main()
