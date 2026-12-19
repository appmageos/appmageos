"""Administrator-gated Root1 actions reached from the desktop (2026-12-07).

The desktop's user-session-server is a system-manager service outside any logind
session. A direct polkit check from it for an auth_admin* action has no session
and no authentication agent, so it can never prompt and always fails: Settings ›
Portal connection was refused even for an unlocked administrator. Every such
action must instead come through the trusted session agent and the caller's
administrator window (Root1 authorize_admin), the path storage, firewall and
disks already use.
"""
from __future__ import annotations

import ast
import json
import pathlib
import re
import sys
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
FACADE = LIB / "appmage-dbus-server.py"
POLICIES = ROOT / "mkosi.extra/usr/share/polkit-1/actions"
SESSION_AGENT_RULE = ROOT / "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules"
sys.path.insert(0, str(LIB))


try:
    import dbus
except ModuleNotFoundError:
    class FakeDBusException(Exception):
        def __init__(self, message="", name=None):
            super().__init__(message)
            self.name = name

        def get_dbus_name(self):
            return self.name

    dbus = types.SimpleNamespace(String=str, UInt32=int, exceptions=types.SimpleNamespace(DBusException=FakeDBusException))
    sys.modules["dbus"] = dbus

from appmage_dbus_server import machine_agent  # noqa: E402

# Callers that are not the desktop: the machine agent (appmage-agent) itself, allowed by
# 30-appmage-remote-session.rules, never a person's session server.
NON_DESKTOP_ACTIONS = {"org.appmage.remote-session.control"}


def facade_methods(*names):
    """RootService methods compiled on their own, bound to a fake service."""
    tree = ast.parse(FACADE.read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "RootService")
    defs = [n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name in names]
    module = ast.Module(body=defs, type_ignores=[])
    namespace = {"dbus": dbus}
    exec(compile(module, str(FACADE), "exec"), namespace)
    return {name: namespace[name] for name in names}


class FakeRoot:
    def __init__(self, agent=True, window=False):
        self.agent, self.window, self.calls = agent, window, []
        methods = facade_methods("authorize_admin", "is_session_agent")
        self.authorize_admin = types.MethodType(methods["authorize_admin"], self)
        self.is_session_agent = types.MethodType(methods["is_session_agent"], self)

    def session_agent_identity_error(self, _sender):
        return None if self.agent else "unexpected process identity"

    def authorize(self, sender, action, session_agent=False):
        self.calls.append((action, session_agent))

    def session_elevation_active(self, _uid):
        return self.window

    def sender_uid(self, _sender):
        return 1000


def policy_defaults():
    out = {}
    for path in POLICIES.glob("*.policy"):
        for match in re.finditer(r'<action id="([^"]+)">.*?<allow_any>([^<]+)</allow_any>', path.read_text(), re.S):
            out[match.group(1)] = match.group(2).strip()
    return out


class AdminAuthorizationTests(unittest.TestCase):
    def test_session_agent_without_an_administrator_window_is_refused(self):
        root = FakeRoot(agent=True, window=False)
        with self.assertRaises(dbus.exceptions.DBusException):
            root.authorize_admin(":1.9", "org.appmage.account.manage-machine")
        self.assertEqual([("org.appmage.account.manage-machine", True)], root.calls)

    def test_session_agent_with_the_window_is_allowed(self):
        root = FakeRoot(agent=True, window=True)
        root.authorize_admin(":1.9", "org.appmage.system.portal.policy")
        self.assertEqual([("org.appmage.system.portal.policy", True)], root.calls)

    def test_any_other_caller_gets_an_interactive_polkit_check(self):
        root = FakeRoot(agent=False)
        root.authorize_admin(":1.9", "org.appmage.system.portal.policy")
        self.assertEqual([("org.appmage.system.portal.policy", False)], root.calls)

    def one_time_root(self, agent=True, window=True):
        """FakeRoot with the facade's one-time approval methods (time from the real module)."""
        import time as real_time
        tree = __import__("ast").parse(FACADE.read_text())
        cls = next(n for n in tree.body if isinstance(n, __import__("ast").ClassDef) and n.name == "RootService")
        defs = [n for n in cls.body if isinstance(n, __import__("ast").FunctionDef)
                and n.name in ("authorize_one_time", "consume_one_time_grant")]
        self.account = "a"
        identity = types.SimpleNamespace(resolve=lambda _uid: self.account, IdentityUnavailable=LookupError)
        namespace = {"dbus": dbus, "time": real_time, "owner_identity": identity}
        exec(compile(__import__("ast").Module(body=defs, type_ignores=[]), str(FACADE), "exec"), namespace)
        root = FakeRoot(agent=agent, window=window)
        root._one_time_grants = {}
        root.authorize_one_time = types.MethodType(namespace["authorize_one_time"], root)
        root.consume_one_time_grant = types.MethodType(namespace["consume_one_time_grant"], root)
        return root, real_time

    def test_the_recovery_key_needs_its_own_one_time_approval_not_the_window(self):
        # disk-encryption-and-home-storage.md §13: the administrator window (which the Assistant's
        # run_privileged also opens) never shows or replaces this computer's recovery key.
        root, clock = self.one_time_root(window=True)
        with self.assertRaises(dbus.exceptions.DBusException):
            root.authorize_one_time(":1.9", "org.appmage.disk.recovery-key.show", "disk.recovery-key")
        self.assertEqual(root.calls, [], "refused before polkit")
        root._one_time_grants[(1000, "disk.recovery-key")] = (int(clock.time() * 1000) + 60_000, "a")
        root.authorize_one_time(":1.9", "org.appmage.disk.recovery-key.show", "disk.recovery-key")
        self.assertEqual(root.calls, [("org.appmage.disk.recovery-key.show", True)])
        with self.assertRaises(dbus.exceptions.DBusException):
            root.authorize_one_time(":1.9", "org.appmage.disk.recovery-key.rotate", "disk.recovery-key")
        root._one_time_grants[(1000, "disk.recovery-key")] = (int(clock.time() * 1000) - 1, "a")
        with self.assertRaises(dbus.exceptions.DBusException):
            root.authorize_one_time(":1.9", "org.appmage.disk.tpm.reseal", "disk.recovery-key")
        self.assertEqual(root._one_time_grants, {}, "an expired approval is spent too")
        root._one_time_grants[(1000, "disk.recovery-key")] = (int(clock.time() * 1000) + 60_000, "a")
        self.account = "the next account with the UID"
        with self.assertRaises(dbus.exceptions.DBusException):
            root.authorize_one_time(":1.9", "org.appmage.disk.recovery-key.show", "disk.recovery-key")

    def test_a_one_time_action_from_anyone_else_is_an_interactive_polkit_check(self):
        root, _clock = self.one_time_root(agent=False)
        root.authorize_one_time(":1.9", "org.appmage.disk.recovery-key.show", "disk.recovery-key")
        self.assertEqual(root.calls, [("org.appmage.disk.recovery-key.show", False)])

    def test_the_session_agent_arms_only_known_scopes_for_a_short_time(self):
        source = FACADE.read_text()
        notify = source[source.index("def SessionOneTimeGrantNotify"):source.index("def StorageDriveList")]
        self.assertIn("self.require_session_agent(sender)", notify)
        self.assertIn("scope not in ONE_TIME_SCOPES", notify)
        self.assertIn('ONE_TIME_SCOPES = {"disk.recovery-key"}', source)
        self.assertIn("ONE_TIME_GRANT_MAX_MS = 2 * 60 * 1000", source)
        disk = (LIB / "appmage_dbus_server/disk_protection.py").read_text()
        self.assertNotIn("authorize_admin(sender, ACTION_", disk, "no key action on the administrator window")

    def test_joining_from_the_desktop_needs_the_account_action_and_window(self):
        service = FakeRoot(agent=True, window=False)
        ops = machine_agent.MachineAgentOperations(service)
        with mock.patch.object(ops, "write_enrollment") as write:
            with self.assertRaises(dbus.exceptions.DBusException):
                ops.enroll(json.dumps({"machineId": "m"}), "t", ":1.9")
            write.assert_not_called()
        service.window = True
        with mock.patch.object(ops, "write_enrollment", return_value={"ok": True}) as write:
            ops.enroll(json.dumps({"machineId": "m"}), "t", ":1.9")
            write.assert_called_once()
        self.assertIn(("org.appmage.account.manage-machine", True), service.calls)
        self.assertNotIn(("org.appmage.remote-session.control", False), service.calls)

    def test_releasing_from_the_desktop_needs_the_window(self):
        ops = machine_agent.MachineAgentOperations(FakeRoot(agent=True, window=False))
        with mock.patch.object(machine_agent, "STATE") as state:
            with self.assertRaises(dbus.exceptions.DBusException):
                ops.clear(":1.9")
            state.__truediv__.assert_not_called()
        with self.assertRaises(dbus.exceptions.DBusException):
            ops.authorize_account_change(":1.9")

    def test_the_machine_agent_keeps_its_own_path(self):
        service = FakeRoot(agent=False)
        machine_agent.MachineAgentOperations(service).authorize_change(":1.4")
        self.assertEqual([("org.appmage.remote-session.control", False)], service.calls)

    def test_no_admin_action_is_checked_directly_where_it_can_never_prompt(self):
        """Fails on the old code: SetPortalUrl and SetUpdatePreferences called polkit directly."""
        defaults = policy_defaults()
        offenders = []
        sources = [FACADE, *sorted((LIB / "appmage_dbus_server").glob("*.py")),
                   *sorted((LIB / "appmage_storage_server").glob("*.py")),
                   *sorted((LIB / "appmage_security_server").glob("*.py"))]
        for path in sources:
            for call in ast.walk(ast.parse(path.read_text())):
                if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "authorize"):
                    continue
                agent = any(k.arg == "session_agent" and isinstance(k.value, ast.Constant) and k.value.value for k in call.keywords)
                action = call.args[1].value if len(call.args) > 1 and isinstance(call.args[1], ast.Constant) else None
                if agent or action is None or action in NON_DESKTOP_ACTIONS:
                    continue
                if defaults.get(action) != "yes":
                    offenders.append(f"{path.name}:{call.lineno} {action}")
        self.assertEqual([], offenders, "use service.authorize_admin(sender, action) for administrator actions")

    def test_policy_and_session_agent_rule_cover_the_admin_actions(self):
        text = (POLICIES / "org.appmage.subsystem.policy").read_text()
        block = re.search(r'<action id="org.appmage.account.manage-machine">.*?</action>', text, re.S).group(0)
        self.assertIn("<allow_active>auth_admin_keep</allow_active>", block)
        self.assertIn("<allow_any>no</allow_any>", block)
        rule = SESSION_AGENT_RULE.read_text()
        for action in ("org.appmage.account.manage-machine", "org.appmage.system.portal.policy", "org.appmage.system.update.policy"):
            self.assertIn(f'action.id === "{action}"', rule)


if __name__ == "__main__":
    unittest.main()
