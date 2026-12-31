"""The holds that keep Wi-Fi power saving off name the open remote sessions: only root can list them."""
import os, pathlib, stat, subprocess, tempfile, unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage-remote-wifi-powersave"


class PowersaveTests(unittest.TestCase):
    def test_nobody_else_can_list_the_sessions_and_a_hold_still_works(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            state, sessions, tools = root / "wifi", root / "sessions", root / "bin"
            (sessions / "s1").mkdir(parents=True)
            tools.mkdir()
            (tools / "iw").write_text("#!/bin/sh\nexit 0\n")
            (tools / "iw").chmod(0o755)
            env = {**os.environ, "PATH": f"{tools}:{os.environ['PATH']}", "APPMAGE_REMOTE_WIFI_STATE": str(state),
                   "APPMAGE_REMOTE_SESSIONS_DIR": str(sessions)}

            def call(*args):
                before = os.umask(0o022)  # the media unit's
                try:
                    subprocess.run(["bash", str(SCRIPT), *args], env=env, check=True, timeout=30)
                finally:
                    os.umask(before)
                return [stat.S_IMODE((state / name).stat().st_mode) for name in (".", "holders")]

            self.assertEqual([0o700, 0o700], call("hold", "s1"))
            self.assertEqual(0o600, stat.S_IMODE((state / "holders/s1").stat().st_mode))
            for name in (".", "holders"):
                (state / name).chmod(0o755)  # as an earlier version left them
            self.assertEqual([0o700, 0o700], call("release", "s1"))
            self.assertTrue((state / "holders/s1").exists(), "the session is still there")
            call("release", "s1", "--final")
            self.assertFalse((state / "holders/s1").exists())


if __name__ == "__main__":
    unittest.main()
