"""Administrator-gated Root1 actions reached from the desktop (2026-12-07).

The desktop's user-session-server is a system-manager service outside any logind
session. A direct polkit check from it for an auth_admin* action has no session
and no authentication agent, so it can never prompt and always fails: Settings ›
Portal connection was refused even for an unlocked administrator. Every such
action must instead come through the trusted session agent; Root1's authorization
table checks the account's role and its open approval.
"""
from __future__ import annotations

import os
import pathlib
import re
import sys
import tempfile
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

from appmage_dbus_server import authorization  # noqa: E402
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import Root, administrator  # noqa: E402

TABLE = authorization.TABLE


def arguments(name):
    """Arguments that make a request an administrator's where the rule looks at them."""
    return {"UserManage": ("privilege", "someone-else", "{}"), "SignInPhotoRemove": ("1001",)}.get(name, ())


class AdminAuthorizationTests(unittest.TestCase):
    ADMIN = sorted(name for name, rule in TABLE.items() if rule.access == authorization.ADMINISTRATOR)

    def refused(self, root, name, *more):
        with self.assertRaises(authorization.dbus.exceptions.DBusException) as caught:
            root.call(name, self.fail, *(more or arguments(name)))
        self.assertIn("NotAuthorized", caught.exception.get_dbus_name())

    def test_every_administrator_method_needs_an_administrator_with_an_open_approval(self):
        self.assertGreater(len(self.ADMIN), 25)
        for name in self.ADMIN:
            if TABLE[name].human_only:
                continue  # test_agent_jobs.py: also needs a caller that can be pinned
            with self.subTest(name):
                self.refused(Root(admin=False, window=True), name)
                self.refused(Root(window=False), name)
                self.refused(Root(window=True, polkit=False), name)
                root = administrator()
                self.assertTrue(root.call(name, lambda *_: True, *arguments(name)))
                action = TABLE[name].action
                self.assertEqual([(action, True)], root.asked)

    def test_what_changes_the_computer_for_everybody_is_the_person_at_its_screen_alone_or_an_administrator(self):
        rule = TABLE["ApplyPendingUpdate"]
        self.assertEqual(authorization.EVERYONE, rule.access)

        def caller(signed_in, at_screen, **more):
            root = Root(**more)
            root.sign_in_scale = types.SimpleNamespace(at_this_computer=lambda uid: uid in at_screen)
            return root, mock.patch.object(authorization.remote_state, "people_signed_in", side_effect=signed_in)

        def ask(signed_in, at_screen, **more):
            root, people = caller(signed_in, at_screen, **more)
            with people:
                return root.call("ApplyPendingUpdate", lambda *_: root.asked)

        alone, others, unknown = lambda: {1000}, lambda: {1000, 1001}, OSError
        self.assertEqual([], ask(alone, {1000}, admin=False))
        for signed_in, at_screen in ((others, {1000}), (alone, set()), (unknown, {1000}), (lambda: set(), {1000}), (lambda: {1001}, {1001})):
            with self.assertRaises(authorization.dbus.exceptions.DBusException):
                ask(signed_in, at_screen, admin=False, window=True)
            with self.assertRaises(authorization.dbus.exceptions.DBusException):
                ask(signed_in, at_screen)  # an administrator without an approval
            self.assertEqual([(rule.action, True)], ask(signed_in, at_screen, window=True))
            self.assertEqual([(rule.action, False)], ask(signed_in, at_screen, agent=False))  # polkit asks for the password

    def test_the_person_whose_desktop_a_remote_session_shows_ends_it_and_nobody_else_without_a_password(self):
        state = authorization.remote_state
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(state, "ROOT", pathlib.Path(folder)), \
                mock.patch.object(state, "OWNER", os.getuid()), \
                mock.patch.object(authorization.pwd, "getpwnam", return_value=types.SimpleNamespace(pw_uid=961)):
            for name, uid in (("mine", 1000), ("theirs", 1001), ("login", 953), ("waiting", None), ("odd", "1000")):
                state.prepare(state.session_dir(name), os.getgid())
                state.write(state.session_dir(name), {"sessionId": name, "uid": uid, "sharedUser": "ravi"})
            close = lambda session, **who: Root(admin=False, agent=False, **who).call("RemoteSessionClose", lambda *_: True, session)
            self.assertTrue(close("mine"))
            for session in ("theirs", "login", "waiting", "odd", "missing", "../mine", ""):
                with self.subTest(session):
                    self.refused(Root(admin=False), "RemoteSessionClose", session)
            self.refused(Root(admin=False, uid=953), "RemoteSessionClose", "login")
            self.assertTrue(close("theirs", uid=961))
            admin = Root(agent=False)
            self.assertTrue(admin.call("RemoteSessionClose", lambda *_: True, "theirs"))
            self.assertEqual([("org.appmage.remote-session.control", False)], admin.asked)  # polkit asks for the password
            for name in ("RemoteSessionCreate", "RemoteSessionReconnect", "RemoteSessionResize", "RemoteSessionList"):
                self.refused(Root(admin=False), name, "mine")

    def test_the_whole_computer_is_ended_from_far_away_by_the_portals_service_or_an_administrator_only(self):
        for name in ("RemoteSessionSwitchConsoleUser", "RemoteSessionLogoutConsoleUser", "RemoteSessionReboot", "RemoteSessionPoweroff"):
            with self.subTest(name), mock.patch.object(authorization.pwd, "getpwnam", return_value=types.SimpleNamespace(pw_uid=961)):
                self.refused(Root(admin=False), name)
                self.refused(Root(admin=False, window=True), name)
                self.refused(Root(admin=False, agent=False, uid=953), name)
                self.refused(Root(admin=False, agent=False, uid=962), name)
                self.refused(Root(uid=961, agent=False, admin=False, polkit=False), name)
                self.assertTrue(Root(uid=961, agent=False, admin=False).call(name, lambda *_: True))

    def test_everyone_signed_in_counts_wherever_they_are(self):
        sessions = [("ravi", 1000, "seat0", "user"), ("dee", 1001, None, "user"), ("greeter", 953, "seat0", "greeter"),
                    ("ravi", 1000, None, "manager"), ("appmage-agent", 961, None, "user")]
        listed = types.SimpleNamespace(stdout=authorization.json.dumps(
            [{"user": u, "uid": i, "seat": s, "class": c} for u, i, s, c in sessions]))
        with mock.patch.object(authorization.remote_state.subprocess, "run", return_value=listed):
            self.assertEqual({1000, 1001}, authorization.remote_state.people_signed_in())
            self.assertEqual({"ravi": 1000}, authorization.remote_state.people_at_screen())

    def test_the_requests_a_person_makes_every_day_ask_root_itself(self):
        for name in ("RunAgentTerminal", "ConfigureAutologin", "RemoteLoginSet", "FirewallConfigure", "NetworkConfigure",
                     "DiskFormat", "KillProcess", "GroupManage", "SetEnabled", "Install", "UserManage",
                     "Control", "StartUpdate", "CancelUpdate"):
            self.assertIn(name, self.ADMIN)

    def test_anyone_may_look_for_an_update_and_only_an_administrator_changes_the_system(self):
        for name in ("CheckForUpdate", "UpdateStatus", "GetUpdatePreferences", "GetUpdateHistory"):
            self.assertTrue(Root(agent=False, admin=False).call(name, lambda *_: True), name)
        for name in ("StartUpdate", "CancelUpdate", "Control"):
            for caller in (Root(agent=False, admin=False), Root(admin=False, window=True), Root(window=False),
                           Root(agent=False, polkit=False)):
                self.refused(caller, name)

    def test_the_automatic_update_of_the_root_timer_needs_no_approval(self):
        timer = Root(uid=0, agent=False)
        self.assertTrue(timer.call("StartUpdate", lambda *_: True))
        self.assertEqual([("org.appmage.system.update.apply", False)], timer.asked, "polkit never asks root")

    def test_ones_own_name_and_password_need_no_approval_and_anyone_elses_do(self):
        with mock.patch.object(authorization.pwd, "getpwnam",
                               side_effect=lambda name: types.SimpleNamespace(pw_uid={"ravi": 1000, "dee": 1001}[name])):
            for action in ("profile", "password"):
                self.assertTrue(Root(admin=False).call("UserManage", lambda *_: True, action, "ravi", "{}"))
                self.refused(Root(admin=False), "UserManage", action, "dee", "{}")
                self.refused(Root(), "UserManage", action, "dee", "{}")
                self.refused(Root(), "UserManage", action, "nobody-here", "{}")
                self.refused(Root(agent=False), "UserManage", action, "ravi", "{}")
            for action in ("privilege", "membership", "remove", "create", "anything"):
                self.refused(Root(), "UserManage", action, "ravi", "{}")
                self.refused(Root(admin=False, window=True), "UserManage", action, "ravi", "{}")

    def test_an_approval_belongs_to_the_account_it_was_given_to(self):
        account = ["a"]
        real = authorization.RootAuthorization
        with mock.patch.object(authorization.owner_identity, "resolve", side_effect=lambda _uid: account[0]):
            root = Root()
            root.open_approval(1000, "a", ["settings.system", "disk.recovery-key"])
            window, once = root._session_elevation[1000]["settings.system"], root._one_time_grants[(1000, "disk.recovery-key")]
            self.assertTrue(real._open(root, window, 1000))
            account[0] = "the next account with the UID"
            self.assertFalse(real._open(root, window, 1000))
            self.assertFalse(real._open(root, once, 1000))

    def test_services_and_the_login_screen_are_known_by_their_uid(self):
        users = {"appmage-agent": 961, "root": 0, "greeter": 953, "appmage-mesh": 962}
        with mock.patch.object(authorization.pwd, "getpwnam", side_effect=lambda name: types.SimpleNamespace(pw_uid=users[name])):
            agent = Root(uid=961, agent=False, admin=False)
            self.assertTrue(agent.call("RemoteSessionCreate", lambda *_: True, "{}"))
            self.assertEqual([("org.appmage.remote-session.control", False)], agent.asked)
            for name in ("RemoteSessionCreate", "MachineLostLock", "MachineRemoved", "SystemUpdateFinalizeResult", "DiskRecoveryPasswordReset"):
                self.refused(Root(admin=False, window=True), name)
            self.refused(administrator(), "SystemUpdateMarkBootResult")
            self.refused(Root(uid=0, agent=False), "DiskRecoveryPasswordReset")
            self.assertTrue(Root(uid=953, agent=False, admin=False).call("DiskRecoveryPasswordReset", lambda *_: True))
            self.assertTrue(Root(uid=0, agent=False).call("SystemUpdateMarkBootResult", lambda *_: True))

    def test_the_computers_account_changes_from_a_root_service_without_a_desktop(self):
        for name in ("RemoteAgentEnroll", "RemoteAgentClear", "SetPortalUrl", "RemovedAccountErase"):
            if TABLE[name].human_only:
                continue
            root = Root(uid=0, agent=False)
            self.assertTrue(root.call(name, lambda *_: True))
            self.assertEqual([(TABLE[name].action, False)], root.asked)

    def test_a_method_without_an_entry_is_refused(self):
        with mock.patch.dict(TABLE, clear=True):
            self.refused(administrator(), "SetPortalUrl")

    def test_the_facade_checks_the_table_before_a_method_runs(self):
        ran = []

        def method(service, value, sender=None):
            ran.append(value)
            return "done"
        method._dbus_is_method, method.__name__ = True, "SetPortalUrl"
        facade = authorization.enforce(type("Facade", (Root,), {"SetPortalUrl": method}))
        with self.assertRaises(authorization.dbus.exceptions.DBusException):
            facade(admin=False, window=True).SetPortalUrl("https://x.example", sender=":1.5")
        self.assertEqual([], ran)
        self.assertEqual("done", facade(window=True).SetPortalUrl("https://x.example", sender=":1.5"))
        self.assertTrue(facade.SetPortalUrl._dbus_is_method, "still exported")

    def test_policy_and_session_agent_rule_cover_the_admin_actions(self):
        text = (POLICIES / "org.appmage.subsystem.policy").read_text()
        block = re.search(r'<action id="org.appmage.account.manage-machine">.*?</action>', text, re.S).group(0)
        self.assertIn("<allow_active>auth_admin_keep</allow_active>", block)
        self.assertIn("<allow_any>no</allow_any>", block)
        rule = SESSION_AGENT_RULE.read_text()
        for action in ("org.appmage.account.manage-machine", "org.appmage.system.portal.policy", "org.appmage.system.update.policy",
                       "org.appmage.system.update.apply", "org.appmage.subsystem.control"):
            wanted = re.search(rf'<action id="{re.escape(action)}">.*?</action>', text, re.S).group(0)
            self.assertIn("<allow_any>no</allow_any><allow_inactive>auth_admin</allow_inactive><allow_active>auth_admin_keep</allow_active>",
                          re.sub(r"\s", "", wanted))
            self.assertIn(f'action.id === "{action}"', rule)


if __name__ == "__main__":
    unittest.main()
