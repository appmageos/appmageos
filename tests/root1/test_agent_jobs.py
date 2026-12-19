"""Only a person erases an account's data: Root1 recognises the Assistant's root job by its systemd
unit, through the pidfd the bus recorded, whatever the command looks like (agent_jobs.py)."""
from __future__ import annotations

import ast
import importlib
import json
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
agent_jobs, account_erase = users.agent_jobs, users.account_erase
if not _had_dbus:
    del sys.modules["dbus"]
_patches = []

JOB = "/system.slice/appmage-agent-root-0123456789abcdef.service"
PERSON = "/user.slice/user-1000.slice/user@1000.service/app.slice/appmage-session-agent.service"


def setUpModule():
    isolate(_patches)
    for module in (users, agent_jobs):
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
    def GetConnectionCredentials(self, _sender):
        return {"ProcessID": self.pid, **({"ProcessFD": Handle(os.pidfd_open(self.pid))} if self.known else {})}


def facade(name):
    tree = ast.parse((LIB / "appmage-dbus-server.py").read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "RootService")
    method = next(n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == name)
    method.decorator_list = []
    space = {"json": json, "agent_jobs": agent_jobs, "account_erase": account_erase, "LOG": mock.Mock(), "INTERFACE": "x"}
    exec(compile(ast.Module(body=[method], type_ignores=[]), name, "exec"), space)
    return space[name]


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

    def service(self, bus):
        return types.SimpleNamespace(
            bus=bus, authorized=[], authorize_admin=lambda *args: self.asked.append(args),
            authorize=lambda *args, **_: self.asked.append(args), sender_uid=lambda _: 1000,
            mesh=types.SimpleNamespace(run_detached=lambda work, reply, error: reply(work())),
            users=types.SimpleNamespace(erase_removed=lambda target: {"data": "erased", "target": target}))

    def test_erase_with_a_removal_is_refused_to_the_assistants_root_job(self):
        self.asked = []
        operations = users.UserOperations(self.service(Bus(self.caller.pid)))
        for cgroup in (JOB, JOB + "/payload"):
            self.in_unit(cgroup)
            self.refused(lambda: operations.begin("remove", "alice", '{"erase": true}', ":1.7"), "Only a person.*Settings")
        self.assertEqual(self.asked, [], "before any administrator check")
        self.in_unit(PERSON)
        self.assertTrue(callable(operations.begin("remove", "alice", '{"erase": true}', ":1.7")), "the Settings dialog")
        self.in_unit(JOB)
        self.assertTrue(callable(operations.begin("remove", "alice", "{}", ":1.7")), "keeping the data is not closed to it")

    def test_erase_of_kept_data_is_refused_to_the_assistants_root_job(self):
        self.asked, answers = [], []
        erase, root = facade("RemovedAccountErase"), self.service(Bus(self.caller.pid))
        self.in_unit(JOB)
        self.refused(lambda: erase(root, "t", ":1.7", answers.append), "Only a person")
        self.assertEqual((self.asked, answers), ([], []))
        self.in_unit(PERSON)
        erase(root, "t", ":1.7", answers.append)
        self.assertEqual(json.loads(answers[0])["data"], "erased")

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

    def test_only_an_administrator_sees_the_removed_accounts(self):
        rows, admin = [{"username": "dee", "bytes": 7}], [False]
        root = types.SimpleNamespace(sender_uid=lambda _: 1000, require_session_agent=lambda _: None,
                                     users=types.SimpleNamespace(removed_accounts=lambda: rows, is_administrator=lambda _: admin[0]))
        listing = facade("RemovedAccountsList")
        self.assertEqual(json.loads(listing(root, ":1.7")), {"accounts": [], "canErase": True})
        admin[0] = True
        self.assertEqual(json.loads(listing(root, ":1.7"))["accounts"], rows)

    def test_an_administrator_is_root_or_in_wheel(self):
        person = types.SimpleNamespace(pw_name="dee", pw_gid=1000)
        with mock.patch.object(users.pwd, "getpwuid", return_value=person), \
                mock.patch.object(users.grp, "getgrnam", return_value=types.SimpleNamespace(gr_gid=998)), \
                mock.patch.object(users.os, "getgrouplist", side_effect=[[1000], [1000, 998]]):
            self.assertFalse(users.UserOperations.is_administrator(1000))
            self.assertTrue(users.UserOperations.is_administrator(1000))
        with mock.patch.object(users.pwd, "getpwuid", side_effect=KeyError):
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
