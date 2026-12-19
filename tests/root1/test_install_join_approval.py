"""The installed system's first join, approved by its installation.

A live-session sign-in that allowed "join the computer you install" is carried into the
installed system, whose first login joins the account (OSPortal OAuthServer.joinAtFirstStart).
Root1's ordinary enrolment needs a fresh administrator window; at first login there is none, so
the installer leaves a one-time, root-owned approval naming the first person's uid and the carried
account (subscription, portal). Only the dedicated verb RemoteAgentEnrollInstall accepts it, only
from that uid's session agent, only within 24 h, only while the computer is in no account; it is
spent on the first attempt whatever the outcome, and leaving the account removes it.
"""
from __future__ import annotations

import json
import os
import pathlib
import pwd
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))


class FakeDBusException(Exception):
    def __init__(self, message="", name=None):
        super().__init__(message)
        self.name = name

    def get_dbus_name(self):
        return self.name


sys.modules.setdefault("dbus", types.SimpleNamespace(exceptions=types.SimpleNamespace(DBusException=FakeDBusException)))
import dbus  # noqa: E402
from appmage_dbus_server import machine_agent  # noqa: E402


class Service:
    def __init__(self, uid=1000, agent=True, window=False):
        self.uid, self.agent, self.window = uid, agent, window
        self.commands, self.checks = [], []

    def run_command(self, argv, timeout=None):
        self.commands.append(argv)

    def is_session_agent(self, _sender):
        return self.agent

    def sender_uid(self, _sender):
        return self.uid

    def session_elevation_active(self, _uid):
        return self.window

    def authorize_admin(self, sender, action):
        self.checks.append(("admin", action))
        if not self.window:
            raise dbus.exceptions.DBusException("Administrator authentication is required.", name="org.appmage.Root1.Error.NotAuthorized")

    def authorize(self, sender, action, session_agent=False):
        self.checks.append(("agent" if session_agent else "polkit", action))


PORTAL = "https://portal.example"
CONFIG = {"machineId": "m-new", "subscriptionId": "sub-a", "agentManagerUrl": "https://portal.example/agent", "portalUrl": PORTAL}


class InstallJoinApproval(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = pathlib.Path(self.tmp.name)
        self.base = base
        self.approval = base / "install-join-approval.json"
        self.owner_root = True
        agent = pwd.struct_passwd(("appmage-agent", "x", 961, 961, "", "/", "/bin/false"))
        real_fstat = os.fstat

        def fstat_as_root(fd):
            info = real_fstat(fd)
            if not self.owner_root:
                return info
            return os.stat_result((info.st_mode, info.st_ino, info.st_dev, info.st_nlink, 0, 0, info.st_size,
                                   info.st_atime, info.st_mtime, info.st_ctime))
        for patch in (mock.patch.object(machine_agent, "STATE", base / "machine-agent"),
                      mock.patch.object(machine_agent, "MARKER", base / "run/enrolled"),
                      mock.patch.object(machine_agent, "PUBLIC", base / "machine-enrollment.json"),
                      mock.patch.object(machine_agent, "INSTALL_JOIN_APPROVAL", self.approval),
                      mock.patch.object(machine_agent.pwd, "getpwnam", return_value=agent),
                      mock.patch.object(machine_agent.os, "chown"),
                      mock.patch.object(machine_agent.os, "fstat", side_effect=fstat_as_root)):
            patch.start()
            self.addCleanup(patch.stop)

    def approve(self, uid=1000, created=None, mode=0o600, subscription="sub-a", portal=PORTAL):
        self.approval.write_text(json.dumps({"schemaVersion": 2, "uid": uid, "createdAt": int(created or time.time()),
                                             "subscriptionId": subscription, "portalUrl": portal}))
        os.chmod(self.approval, mode)

    def enroll_install(self, service=None, config=CONFIG):
        return machine_agent.MachineAgentOperations(service or Service()).enroll_install(json.dumps(config), "agent-token", ":1.5")

    def joined(self):
        return (self.base / "machine-agent/agent-config.json").exists()

    def test_the_first_person_joins_at_first_login_without_a_second_prompt(self):
        self.approve()
        service = Service()
        result = json.loads(self.enroll_install(service))
        self.assertEqual(result["approvedBy"], "installation")
        self.assertIn(("agent", machine_agent.ACCOUNT_ACTION), service.checks, "the session agent's polkit detail is still checked")
        self.assertNotIn(("admin", machine_agent.ACCOUNT_ACTION), service.checks)
        self.assertTrue(self.joined())
        self.assertFalse(self.approval.exists(), "used once")

    def test_only_the_dedicated_verb_accepts_it(self):
        self.approve()
        with self.assertRaises(dbus.exceptions.DBusException):
            machine_agent.MachineAgentOperations(Service()).enroll(json.dumps(CONFIG), "agent-token", ":1.5")
        self.assertFalse(self.joined())
        with self.assertRaises(dbus.exceptions.DBusException):
            self.enroll_install(Service(agent=False))

    def test_another_person_account_portal_an_old_or_loose_approval_is_refused_and_spent(self):
        cases = [dict(uid=1001), dict(subscription="sub-other"), dict(portal="https://other.example"),
                 dict(created=time.time() - 25 * 3600), dict(mode=0o644), dict(subscription=""), "not-root", "link"]
        for case in cases:
            self.owner_root = case != "not-root"
            if case == "link":
                target = self.base / "elsewhere.json"
                target.write_text(json.dumps({"uid": 1000, "createdAt": int(time.time()), "subscriptionId": "sub-a", "portalUrl": PORTAL}))
                os.chmod(target, 0o600)
                self.approval.symlink_to(target)
            else:
                self.approve(**(case if isinstance(case, dict) else {}))
            with self.assertRaises(dbus.exceptions.DBusException, msg=str(case)):
                self.enroll_install()
            self.assertFalse(self.joined(), case)
            self.assertFalse(self.approval.exists() and not self.approval.is_symlink(), f"spent on the first attempt: {case}")
            if self.approval.is_symlink():
                self.approval.unlink()
        self.owner_root = True

    def test_spent_on_the_first_attempt_even_when_the_join_fails(self):
        self.approve()
        with mock.patch.object(machine_agent.MachineAgentOperations, "write_enrollment", side_effect=RuntimeError("disk full")):
            with self.assertRaises(RuntimeError):
                self.enroll_install()
        self.assertFalse(self.approval.exists())
        with self.assertRaises(dbus.exceptions.DBusException):
            self.enroll_install()

    def test_the_agent_manager_must_be_the_portals_own(self):
        for manager in ["https://evil.example/agent", "http://portal.example/agent", "https://portal.example.evil.test/agent", "ftp://portal.example"]:
            self.approve()
            with self.assertRaises(dbus.exceptions.DBusException, msg=manager):
                self.enroll_install(config={**CONFIG, "agentManagerUrl": manager})
            self.assertFalse(self.joined(), manager)
        ok = machine_agent.agent_manager_belongs_to_portal
        self.assertTrue(ok("https://agent-dev.appmage.online", "https://osportal-dev.appmage.online"))
        self.assertTrue(ok("http://192.168.1.49:4040", "http://192.168.1.49:4035"))
        self.assertFalse(ok("http://192.168.1.50:4040", "http://192.168.1.49:4035"))
        self.assertFalse(ok("https://agent.other.online", "https://osportal-dev.appmage.online"))

    def test_a_joined_computer_refuses_it(self):
        (self.base / "machine-agent").mkdir(parents=True, exist_ok=True)
        (self.base / "machine-agent/agent-config.json").write_text(json.dumps({"subscriptionId": "sub-other"}))
        self.approve()
        with self.assertRaises(dbus.exceptions.DBusException):
            self.enroll_install()

    def test_an_administrator_join_and_leaving_remove_it(self):
        self.approve()
        machine_agent.MachineAgentOperations(Service(window=True)).enroll(json.dumps(CONFIG), "agent-token", ":1.5")
        self.assertFalse(self.approval.exists())
        self.approve()
        machine_agent.MachineAgentOperations(Service(window=True)).clear(":1.5")
        self.assertFalse(self.approval.exists())


if __name__ == "__main__":
    unittest.main()
