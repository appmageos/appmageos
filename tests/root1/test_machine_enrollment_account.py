"""One computer, one AppMage Account (machine-groups-and-sync.md §21 #4).

Before 2026-12-13 a second person who signed in and joined with a login from another account
silently re-enrolled the computer into that account: Root1's write_enrollment overwrote the
machine-wide enrolment whatever subscription it named. Now a join for another subscription is
refused until a local administrator leaves the account first (clear, polkit-gated), and Root1
keeps a world-readable summary of the enrolment (no secrets) so every person's session reads the
same machine-wide account.
"""
from __future__ import annotations

import json
import pathlib
import pwd
import stat
import sys
import tempfile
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
    def __init__(self):
        self.commands, self.checks = [], []

    def run_command(self, argv, timeout=None):
        self.commands.append(argv)

    def is_session_agent(self, _sender):
        return True

    def authorize_admin(self, sender, action):
        self.checks.append(action)

    def authorize(self, sender, action):
        self.checks.append(action)


def config(subscription, machine="m-1", **extra):
    return {"machineId": machine, "subscriptionId": subscription, "agentManagerUrl": "https://portal.example/agent",
            "portalUrl": "https://portal.example", **extra}


class MachineEnrollmentAccountTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = pathlib.Path(self.tmp.name)
        agent = pwd.struct_passwd(("appmage-agent", "x", 961, 961, "", "/", "/bin/false"))
        for patch in (mock.patch.object(machine_agent, "STATE", base / "machine-agent"),
                      mock.patch.object(machine_agent, "MARKER", base / "run/enrolled"),
                      mock.patch.object(machine_agent, "PUBLIC", base / "machine-enrollment.json", create=True),
                      mock.patch.object(machine_agent.pwd, "getpwnam", return_value=agent),
                      mock.patch.object(machine_agent.os, "chown")):
            patch.start()
            self.addCleanup(patch.stop)
        self.base = base
        self.service = Service()
        self.ops = machine_agent.MachineAgentOperations(self.service)

    def tearDown(self):
        self.tmp.cleanup()

    def test_rejoining_the_same_account_is_allowed(self):
        self.ops.write_enrollment(config("sub-a"), "t1")
        self.ops.write_enrollment(config("sub-a", agentToken=None), "t2")
        self.assertEqual("t2\n", (self.base / "machine-agent/agent-token").read_text())

    def test_another_account_is_refused_until_the_computer_leaves(self):
        self.ops.write_enrollment(config("sub-a"), "t1")
        with self.assertRaises(dbus.exceptions.DBusException) as refused:
            self.ops.write_enrollment(config("sub-b", machine="m-2"), "t2")
        self.assertEqual("org.appmage.Root1.Error.OtherAccount", refused.exception.get_dbus_name())
        saved = json.loads((self.base / "machine-agent/agent-config.json").read_text())
        self.assertEqual("sub-a", saved["subscriptionId"], "the first account's enrolment is untouched")
        self.assertEqual("t1\n", (self.base / "machine-agent/agent-token").read_text())
        # Release (an administrator's clear), then join: allowed.
        self.ops.clear(":1.9")
        self.assertIn(machine_agent.ACCOUNT_ACTION, self.service.checks)
        self.ops.write_enrollment(config("sub-b", machine="m-2"), "t2")
        self.assertEqual("sub-b", json.loads((self.base / "machine-agent/agent-config.json").read_text())["subscriptionId"])

    def test_every_session_reads_a_public_summary_without_secrets(self):
        self.ops.write_enrollment(config("sub-a", accountName="Home", agentToken="secret"), "t1")
        public = self.base / "machine-enrollment.json"
        self.assertEqual(0o644, stat.S_IMODE(public.stat().st_mode))
        summary = json.loads(public.read_text())
        self.assertEqual({"machineId": "m-1", "subscriptionId": "sub-a", "portalUrl": "https://portal.example",
                          "accountName": "Home"}, summary)
        self.assertNotIn("t1", public.read_text())
        self.assertNotIn("secret", public.read_text())
        self.ops.clear(":1.9")
        self.assertFalse(public.exists(), "leaving removes the summary")


if __name__ == "__main__":
    unittest.main()
