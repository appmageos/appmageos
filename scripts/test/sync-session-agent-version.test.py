"""`just sync -a` refuses a machine whose session agent is older than the app code (every administrator
prompt would fail there). The snippet of sync-all.sh runs against a fake machine; none is touched.
"""
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
LINES = (ROOT / "scripts/sync-all.sh").read_text().splitlines()
MARKER = "SessionElevationAuthenticate"


def snippet():
    marked = next(i for i, line in enumerate(LINES) if MARKER in line and "grep -aq" in line)
    start = max(i for i in range(marked + 1) if LINES[i].startswith("if "))
    return "\n".join(LINES[start:LINES.index("fi", start) + 1])


class SessionAgentVersion(unittest.TestCase):
    def sync(self, agent, app_only, reach="bash -c"):
        with tempfile.TemporaryDirectory() as folder:
            program = pathlib.Path(folder) / "agent"
            program.write_bytes(agent)
            code = snippet().replace('/usr/bin/appmage-session-agent"', f'{program}"')
            self.assertIn(str(program), code)
            return subprocess.run(["bash", "-euc", f"APP_ONLY={app_only}; INSTANCE_NAME=x; VM_SSH_HOST=h; VM_SSH_PORT=1; ssh_base=({reach})\n{code}\necho went on"],
                                  capture_output=True, text=True)

    def test_an_older_agent_stops_an_app_only_sync(self):
        result = self.sync(b"\0old\0", 1)
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertIn("just sync --instance x", result.stderr)

    def test_a_matching_agent_and_a_full_sync_go_on(self):
        self.assertEqual(self.sync(b"\0" + MARKER.encode() + b"\0", 1).stdout, "went on\n")
        self.assertEqual(self.sync(b"\0old\0", 0).stdout, "went on\n")

    def test_a_lost_connection_says_so_and_nothing_about_the_agent(self):
        result = self.sync(b"\0" + MARKER.encode() + b"\0", 1, reach="bash -c 'exit 255' --")
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertIn("no connection to 'x'", result.stderr)
        self.assertNotIn("older", result.stderr)

    def test_the_agent_holds_the_marker(self):
        self.assertIn(f'"{MARKER}"', (ROOT / "subsystems/web-runtime/session-agent/src/main.rs").read_text())


if __name__ == "__main__":
    unittest.main()
