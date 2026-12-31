#!/usr/bin/env python3
"""The check for known security faults in an image's packages (scripts/check-package-advisories.py)."""
import importlib.util
import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/check-package-advisories.py"
spec = importlib.util.spec_from_file_location("package_advisories", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def entry(name="AVG-1", status="Vulnerable", severity="High", fixed=None, issues=("CVE-1",)):
    return {"name": name, "packages": ["pam"], "status": status, "severity": severity, "fixed": fixed, "issues": list(issues)}


class Advisories(unittest.TestCase):
    def concerning(self, version="1.7.3-1", **fields):
        return check.concerning({"pam": version}, [entry(**fields)])

    def test_open_and_later_fixed_ones_concern_us(self):
        self.assertTrue(self.concerning())
        self.assertTrue(self.concerning(status="Unknown"))
        self.assertTrue(self.concerning(status="Fixed", fixed="1.7.10-1"))
        self.assertFalse(self.concerning(status="Fixed", fixed="1.7.3-1"))
        self.assertFalse(self.concerning(status="Not affected"))
        self.assertFalse(check.concerning({"bash": "1-1"}, [entry()]))

    def test_a_serious_one_needs_a_decision_with_a_reason_and_a_source(self):
        good = {"issues": ["CVE-1"], "why": "fixed", "source": "https://example.org", "from": "1.7.1"}
        self.assertEqual(check.report(self.concerning(), {})[1], 1)
        self.assertEqual(check.report(self.concerning(severity="Critical"), {})[1], 1)
        self.assertEqual(check.report(self.concerning(severity="Low"), {})[1], 0)
        self.assertEqual(check.report(self.concerning(), {"AVG-1": good})[1], 0)
        for missing in ("why", "source", "issues"):
            self.assertEqual(check.report(self.concerning(), {"AVG-1": {**good, missing: ""}})[1], 1)
        self.assertEqual(check.report(self.concerning(issues=("CVE-1", "CVE-2")), {"AVG-1": good})[1], 1)
        self.assertEqual(check.report(self.concerning(version="1.7.0-1"), {"AVG-1": good})[1], 1)

    def test_no_answer_is_a_failure(self):
        for text in ("", "<html>", "[]", "{}", json.dumps([entry()]), json.dumps([{}] * 3000), json.dumps([1] * 3000)):
            with self.subTest(text[:20]), self.assertRaises(SystemExit):
                check.advisories(text)

    def test_without_network_the_step_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            listed = pathlib.Path(folder) / "x.packages.tsv"
            listed.write_text("# X (1 packages)\npam\t1.7.3-1\tpam\tboth\tGPL\tArch Linux\n")
            with mock.patch.object(check, "URL", "https://127.0.0.1:1/none"), mock.patch.object(sys, "argv", ["x", str(listed)]):
                with self.assertRaises(SystemExit) as stopped:
                    check.main()
            self.assertIn("nothing is known", str(stopped.exception))

    def test_a_list_that_was_cut_off_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            listed = pathlib.Path(folder) / "x.packages.tsv"
            listed.write_text("# X (2 packages)\npam\t1.7.3-1\tpam\tboth\tGPL\tArch Linux\n")
            with self.assertRaises(SystemExit):
                check.packages(listed)

    def test_an_empty_list_is_refused(self):
        with tempfile.NamedTemporaryFile() as empty, self.assertRaises(SystemExit):
            check.packages(pathlib.Path(empty.name))


if __name__ == "__main__":
    unittest.main()
