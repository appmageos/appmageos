"""Input-only sessions (a phone as touchpad) stand beside desktop sessions: neither closes the other,
their number is limited, and one that ended itself is removed. Whom they may control: tests/root1/test_shared_screen.py.
"""
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

try:
    import dbus
except ImportError:  # a build machine without python-dbus: only the exception is used here
    class DBusException(Exception):
        def __init__(self, *args, name=None):
            super().__init__(*args)
            self.name = name

        def get_dbus_name(self):
            return self.name

    dbus = types.ModuleType("dbus")
    dbus.exceptions = types.SimpleNamespace(DBusException=DBusException)
    sys.modules["dbus"] = dbus

ROOT = pathlib.Path(__file__).resolve().parents[1]
PKG = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(PKG))
SPEC = importlib.util.spec_from_file_location("appmage_dbus_server.remote_sessions", PKG / "appmage_dbus_server/remote_sessions.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class InputSessionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        patcher = mock.patch.object(MODULE, "REMOTE_ROOT", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        owner = mock.patch.object(MODULE.remote_state, "OWNER", os.getuid())
        owner.start()
        self.addCleanup(owner.stop)
        self.ops = MODULE.RemoteSessionOperations(mock.Mock())

    def session(self, sid, mode, at="1", user="alice"):
        (self.root / sid).mkdir()
        (self.root / sid / "descriptor.json").write_text(json.dumps({"sessionId": sid, "mode": mode, "username": user, "createdAt": at}))
        (self.root / sid / "descriptor.json").chmod(0o640)

    def after(self, new, mode, running=(), stuck=()):
        """The sessions left. `running`: units that run until they are stopped; `stuck`: ones that do not end at all."""
        running = {*running, *stuck}

        def run(command, **_options):
            out = ""
            if command[:2] == ["loginctl", "list-sessions"]:
                out = "[]"
            elif command[:2] == ["systemctl", "show"]:
                # As systemd answers, also for a unit that never ran: one block each, an empty line between them.
                out = "\n".join(f"ControlGroup=\nActiveState={'active' if unit in running else 'inactive'}\n" for unit in command if unit.endswith(".service"))
            elif command[:2] == ["systemctl", "stop"]:
                running.difference_update(set(command) - set(stuck))
            return mock.Mock(stdout=out, returncode=0)

        with mock.patch.object(MODULE.subprocess, "run", side_effect=run), mock.patch.object(MODULE, "KILLED_SECONDS", 0):
            self.ops.cleanup_stale(new, "alice", mode)
        return sorted(p.name for p in self.root.iterdir() if p.name != ".locks")

    def test_a_desktop_session_and_an_input_session_leave_each_other_alone(self):
        self.session("pad", "input")
        self.session("desk", "shadow")
        self.assertEqual(self.after("pad2", "input"), ["desk", "pad"])
        self.assertEqual(self.after("desk2", "shadow"), ["pad"], "a desktop session replaces the other one only")
        self.session("private", "virtual")
        self.assertEqual(self.after("desk3", "shadow"), ["pad"])

    def test_the_number_of_input_sessions_is_limited(self):
        for i in range(6):
            self.session(f"pad{i}", "input", at=f"2026-01-0{i + 1}")
        self.session("other", "input", at="2025-01-01", user="bob")
        self.assertEqual(self.after("new", "input"), ["other", "pad3", "pad4", "pad5"], "the oldest go; four with the new one")

    def test_input_sessions_that_ended_or_still_run_make_room_and_one_that_cannot_be_ended_stays(self):
        for i in range(6):
            self.session(f"pad{i}", "input", at=f"2026-01-0{i + 1}")
        unit = "appmage-remote-input@{}.service".format
        # pad0 ended long ago and only its folder is left; pad1 still runs; pad2 does not end.
        left = self.after("new", "input", running=[unit("pad1"), unit("pad5")], stuck=[unit("pad2")])
        self.assertEqual(left, ["pad2", "pad3", "pad4", "pad5"])

    def test_only_an_input_session_that_ended_itself_is_removed(self):
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        log = self.root / "systemctl.log"
        (bin_dir / "systemctl").write_text(f"#!/bin/sh\necho \"$@\" >> {log}\n")
        (bin_dir / "systemd-run").write_text(f"#!/bin/sh\necho \"systemd-run $@\" >> {log}\n")
        for tool in ("systemctl", "systemd-run"):
            (bin_dir / tool).chmod(0o755)

        def ended(sid, status, code="exited"):
            env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "APPMAGE_REMOTE_SESSIONS_DIR": str(self.root), "EXIT_CODE": code, "EXIT_STATUS": status}
            subprocess.run(["bash", str(PKG / "appmage-remote-session-cleanup"), "over", sid], env=env, capture_output=True, check=True)
            return not (self.root / sid).exists()

        self.session("pad", "input")
        self.session("desk", "shadow")
        self.assertFalse(ended("pad", "0"), "a worker that restarts keeps its session")
        self.assertFalse(ended("pad", "TERM", "killed"))
        self.assertTrue(ended("pad", "2"))
        self.assertEqual(log.read_text().strip(), "stop --no-block appmage-remote-input@pad.service")
        log.write_text("")
        self.session("private", "virtual")
        self.assertFalse(ended("private", "2"), "a private desktop is never ended by this")
        self.assertFalse(ended("desk", "0"))
        self.assertEqual(log.read_text(), "")
        self.assertFalse(ended("desk", "2"), "Root1 removes it, once its programs have ended")
        self.assertRegex(log.read_text(), r"^systemd-run .*--no-block .*--unit=appmage-remote-session-close-desk .*/appmage-remote-session-cleanup close desk\n$")

    def test_a_shared_screen_that_is_over_goes_through_root1s_close(self):
        bin_dir, log, state, failures = (self.root / name for name in ("bin", "log", "state", "failures"))
        bin_dir.mkdir()
        (bin_dir / "systemctl").write_text(f"#!/bin/sh\ncat {state}\n")
        # Root1 is away for the first calls, then closes the session.
        (bin_dir / "busctl").write_text(f'#!/bin/bash\necho "$@" >> {log}\nn=$(cat {failures}); [ "$n" = 0 ] || {{ echo $((n - 1)) > {failures}; exit 1; }}\n')
        for tool in ("systemctl", "busctl"):
            (bin_dir / tool).chmod(0o755)

        def close(sid, unit="inactive", fails=0):
            log.write_text("")
            state.write_text(unit)
            failures.write_text(str(fails))
            env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "APPMAGE_REMOTE_SESSIONS_DIR": str(self.root), "APPMAGE_REMOTE_CLOSE_PAUSE": "0"}
            done = subprocess.run(["bash", str(PKG / "appmage-remote-session-cleanup"), "close", sid], env=env, capture_output=True)
            return done.returncode, log.read_text().splitlines()

        call = "--timeout=90 call org.appmage.Root1 /org/appmage/Root1 org.appmage.Root1 RemoteSessionClose s desk"
        self.session("desk", "shadow")
        self.assertEqual(close("desk"), (0, [call]))
        self.assertEqual(close("desk", "deactivating", fails=2), (0, [call] * 3))
        self.assertEqual(close("desk", fails=99), (1, [call] * 6), "it stays listed, and the log says so")
        for state_now in ("active", "activating"):
            self.assertEqual(close("desk", state_now), (0, []), "somebody came back")
        self.assertEqual(close("gone"), (0, []))


if __name__ == "__main__":
    unittest.main()
