import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("check_oom_policy", ROOT / "scripts/check-oom-policy.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class OomPolicy(unittest.TestCase):
    def test_a_unit_and_a_drop_in_that_leave_the_default_are_named(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            for name, text in {
                "mkosi.extra/a.service": "[Service]\nOOMScoreAdjust=-900\n",
                "subsystems/b.service.d/oom.conf": "[Service]\nManagedOOMPreference=omit\n# OOMPolicy=continue\n",
                "subsystems/good.service": "[Service]\nOOMScoreAdjust=100\nOOMPolicy=continue\n",
                "subsystems/plain.service": "[Service]\nExecStart=/bin/true\n",
            }.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            self.assertEqual([p.split(":")[0] for p in check.problems(root)], ["mkosi.extra/a.service", "subsystems/b.service.d/oom.conf"])

    def test_the_session_server_and_the_desktop_outlive_a_program(self):
        self.assertEqual(check.problems(), [])
        systemd = ROOT / "subsystems/web-runtime/apps/user-session-server/systemd"
        for unit in ("user-session-server@.service", "appmage-desktop-shell.service", "appmage-browser.service"):
            self.assertRegex((systemd / unit).read_text(), r"(?m)^OOMPolicy=continue$", unit)


if __name__ == "__main__":
    unittest.main()
