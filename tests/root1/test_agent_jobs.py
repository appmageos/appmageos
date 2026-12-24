"""Only a person erases an account's data: Root1 recognises the Assistant's root job by its systemd
unit, through the pidfd the bus recorded, whatever the command looks like (agent_jobs.py)."""
from __future__ import annotations

import importlib
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(LIB))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

_had_dbus = "dbus" in sys.modules
sys.modules.setdefault("dbus", fake_dbus_module())
users = importlib.import_module("appmage_dbus_server.users")
agent_jobs, account_erase, authorization = users.agent_jobs, users.account_erase, users.authorization
from _dbus_bindings import UInt32, UnixFd  # noqa: E402
from real_dbus import StandIn  # noqa: E402
from root1_call import Root  # noqa: E402
if not _had_dbus:
    del sys.modules["dbus"]
_patches = []

JOB = "/system.slice/appmage-agent-root-0123456789abcdef.service"
PERSON = "/user.slice/user-1000.slice/user@1000.service/app.slice/appmage-session-agent.service"


def setUpModule():
    isolate(_patches)
    for module in (users, agent_jobs, authorization):
        module.dbus.Interface = lambda target, _name: target


def tearDownModule():
    restore(_patches)


class Handle:
    def __init__(self, fd): self.fd = fd
    def take(self): return self.fd


class Bus:
    """The bus daemon's answer about one caller."""
    def __init__(self, pid=None, known=True):
        self.pid, self.known = pid, known
    def get_object(self, *_): return self
    def GetConnectionCredentials(self, sender):
        def credentials(_sender):
            fd = os.pidfd_open(self.pid) if self.known else None
            try:
                return {"ProcessID": UInt32(self.pid), **({"ProcessFD": UnixFd(fd)} if self.known else {})}
            finally:
                if fd is not None:
                    os.close(fd)
        return StandIn("org.freedesktop.DBus", GetConnectionCredentials=credentials).GetConnectionCredentials(sender)


class JobCaller(Root):
    """The real decision with the real caller lookup: only the session agent test is a stand-in."""
    def __init__(self, bus, **more):
        super().__init__(window=True, **more)
        self.bus = bus


class AgentJobTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.proc = pathlib.Path(temp.name)
        (self.proc / "self").mkdir()
        (self.proc / "self/fdinfo").symlink_to("/proc/self/fdinfo")
        self.enterContext(mock.patch.object(agent_jobs, "PROC", self.proc))
        self.enterContext(mock.patch.object(account_erase, "ENABLED", True))
        self.caller = subprocess.Popen(["sleep", "60"])
        self.addCleanup(self.caller.wait)
        self.addCleanup(self.caller.kill)

    def in_unit(self, cgroup, pid=None):
        folder = self.proc / str(pid or self.caller.pid)
        folder.mkdir(exist_ok=True)
        (folder / "cgroup").write_text(f"0::{cgroup}\n")

    def refused(self, call, words):
        with self.assertRaisesRegex(FakeDBusException, words) as error:
            call()
        self.assertEqual(error.exception.name, agent_jobs.REFUSED)

    def test_erase_with_a_removal_is_refused_to_the_assistants_root_job(self):
        caller = JobCaller(Bus(self.caller.pid))
        erase = ("remove", "alice", '{"erase": true}')
        for cgroup in (JOB, JOB + "/payload"):
            self.in_unit(cgroup)
            self.refused(lambda: caller.call("UserManage", self.fail, *erase), "Only a person.*Settings")
        self.assertEqual(caller.asked, [], "before any administrator check")
        self.in_unit(PERSON)
        self.assertTrue(caller.call("UserManage", lambda *_: True, *erase), "the Settings dialog")
        self.in_unit(JOB)
        self.assertTrue(caller.call("UserManage", lambda *_: True, "remove", "alice", "{}"), "keeping the data is not closed to it")

    def test_erase_of_kept_data_is_refused_to_the_assistants_root_job(self):
        caller = JobCaller(Bus(self.caller.pid))
        self.in_unit(JOB)
        self.refused(lambda: caller.call("RemovedAccountErase", self.fail, "t"), "Only a person")
        self.assertEqual(caller.asked, [])
        self.in_unit(PERSON)
        self.assertEqual(caller.call("RemovedAccountErase", lambda *_: "erased", "t"), "erased")

    def test_the_session_agent_is_its_own_executable_in_its_own_unit(self):
        caller = types.SimpleNamespace(bus=Bus(self.caller.pid), sender_uid=lambda _: 1000)
        problem = lambda: authorization.RootAuthorization.session_agent_identity_error(caller, ":1.7")  # noqa: E731
        self.in_unit(PERSON)
        exe = self.proc / str(self.caller.pid) / "exe"
        exe.symlink_to(authorization.SESSION_AGENT_EXE)
        self.assertIsNone(problem())
        for cgroup in (PERSON.replace("1000", "1001"), PERSON + "/child", PERSON.replace("app.slice/", "app.slice/x-"),
                       "/user.slice/user-1000.slice/user@1000.service/app.slice/run-appmage-session-agent.service.scope"):
            self.in_unit(cgroup)
            self.assertIsNotNone(problem(), cgroup)
        self.in_unit(PERSON)
        exe.unlink()
        exe.symlink_to("/usr/bin/python3")
        self.assertIsNotNone(problem())
        caller.bus.known = False
        self.assertIsNotNone(problem(), "a caller the bus can't pin is not the agent")

    def test_a_caller_that_cannot_be_identified_is_refused(self):
        self.refused(lambda: agent_jobs.refuse_caller(Bus(self.caller.pid, known=False), ":1.7"), "can't be identified")
        self.refused(lambda: agent_jobs.refuse_caller(Bus(self.caller.pid), ":1.7"), "can't be identified")  # no cgroup
        self.in_unit("")
        self.refused(lambda: agent_jobs.refuse_caller(Bus(self.caller.pid), ":1.7"), "can't be identified")

    def test_a_caller_that_ended_is_refused_whoever_has_its_pid_now(self):
        self.in_unit(PERSON)  # what /proc says now may be about the next process with this PID
        fd = os.pidfd_open(self.caller.pid)
        self.caller.kill()
        self.caller.wait()
        bus = Bus(self.caller.pid)
        bus.GetConnectionCredentials = lambda _: {"ProcessFD": Handle(fd)}
        self.refused(lambda: agent_jobs.refuse_caller(bus, ":1.7"), "can't be identified")

    def test_a_caller_that_ends_between_the_two_reads_is_refused(self):
        self.in_unit(PERSON)
        fd = os.pidfd_open(self.caller.pid)
        self.addCleanup(os.close, fd)
        (self.proc / "self/fdinfo").unlink()
        (self.proc / "self/fdinfo").mkdir()
        (self.proc / "self/fdinfo" / str(fd)).write_text(f"Pid:\t{self.caller.pid}\n")  # read while it still ran
        self.assertFalse(agent_jobs.in_agent_job(fd))
        self.caller.kill()
        self.caller.wait()
        with self.assertRaises(agent_jobs.Unidentified):
            agent_jobs.in_agent_job(fd)

    def test_the_root_helper_looks_at_itself_without_any_variable(self):
        operations = users.UserOperations(service=None)
        self.in_unit(JOB, os.getpid())
        with mock.patch.dict(os.environ):
            os.environ.pop("APPMAGE_ACTOR", None)
            self.refused(lambda: operations.remove("alice", {"erase": True}), "Only a person")
            self.refused(lambda: operations.erase_removed("t"), "Only a person")

    def test_an_administrator_is_root_or_in_wheel(self):
        person = types.SimpleNamespace(pw_name="dee", pw_uid=1000, pw_gid=1000)
        with mock.patch.object(authorization.pwd, "getpwuid", return_value=person), \
                mock.patch.object(authorization.grp, "getgrnam", return_value=types.SimpleNamespace(gr_gid=998)), \
                mock.patch.object(authorization.os, "getgrouplist", side_effect=[[1000], [1000, 998]]):
            self.assertFalse(users.UserOperations.is_administrator(1000))
            self.assertTrue(users.UserOperations.is_administrator(1000))
        with mock.patch.object(authorization.pwd, "getpwuid", side_effect=KeyError):
            self.assertFalse(users.UserOperations.is_administrator(1000), "unknown")


class RecoveryUnitTests(unittest.TestCase):
    def test_it_runs_before_every_kind_of_sign_in_and_upgraded_computers_have_it(self):
        units = ROOT / "mkosi.extra/usr/lib/systemd/system"
        before = next(line for line in (units / "appmage-account-recovery.service").read_text().splitlines()
                      if line.startswith("Before=")).removeprefix("Before=").split()
        self.assertLessEqual({"systemd-user-sessions.service", "greetd.service", "appmage-dbus-server.service"}, set(before))
        # In /usr, which an image upgrade replaces. A preset only applies to a new /etc.
        link = units / "systemd-user-sessions.service.wants/appmage-account-recovery.service"
        self.assertEqual(os.readlink(link), "../appmage-account-recovery.service")


if __name__ == "__main__":
    unittest.main()
