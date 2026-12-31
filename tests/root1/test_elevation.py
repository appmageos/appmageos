"""An administrator's approval is opened by root, after root checked the password
(privilege-elevation-and-root-execution.md, "Authentication and grant lifetime")."""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from appmage_dbus_server import agent_commands, authorization, elevation, password_check  # noqa: E402
from root1_call import Root as Fake, denied  # noqa: E402

REFUSED = denied(elevation.dbus, agent_commands.dbus)
SECRET = b"s3cret pass"


class Root(Fake):
    """The real approvals, for one account (homed UUID "a")."""
    _open = authorization.RootAuthorization._open


class Pipe:
    """What dbus-python hands over for an ``h`` argument."""
    def __init__(self, data=SECRET, close=True):
        self.fd, writer = os.pipe()
        os.write(writer, data)
        self.writer = None if close else writer
        if close:
            os.close(writer)

    def take(self):
        return self.fd


class ElevationTests(unittest.TestCase):
    def setUp(self):
        self.account = "a"
        self.clock = [100.0]
        self.asked = []
        self.verdict = password_check.CORRECT
        for target, name, value in (
                (elevation.owner_identity, "resolve", lambda _uid: self.account),
                (elevation.pwd, "getpwuid", lambda _uid: types.SimpleNamespace(pw_name="ravi"))):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.root = self.make()

    def make(self, **who):
        root = Root(**who)
        root.log = mock.Mock()
        root.elevation = elevation.ElevationOperations(root, verify=self.verify, clock=lambda: self.clock[0])
        return root

    def verify(self, username, secret):
        self.asked.append((username, secret))
        return self.verdict

    def approve(self, scopes=("settings.system",), pipe=None, root=None, **more):
        root = root or self.root
        begin = root.elevation.begin
        return json.loads(root.call("SessionElevationAuthenticate", begin, pipe or Pipe(), json.dumps({"scopes": list(scopes), **more}))())

    def refused(self, call, name):
        with self.assertRaises(REFUSED) as caught:
            call()
        self.assertEqual(f"org.appmage.Root1.Error.{name}", caught.exception.get_dbus_name())

    def allowed(self, name, root=None, arguments=()):
        try:
            return (root or self.root).call(name, lambda *_: True, *arguments)
        except REFUSED:
            return False

    def test_the_right_password_opens_exactly_what_was_asked_for(self):
        self.assertFalse(self.allowed("SetPortalUrl"))
        opened = self.approve(["settings.system", "app.launch.elevated"])["expiresAt"]
        self.assertEqual(["settings.system"], list(opened), "a scope Root1 does not know opens nothing")
        self.assertEqual([("ravi", SECRET)], self.asked)
        for name, wanted in (("SetPortalUrl", True), ("NetworkConfigure", True), ("SetAiDevicePolicy", True),
                             ("DiskFormat", False), ("RunAgentTerminal", False), ("KillProcess", False),
                             ("FirewallConfigure", False), ("DiskRecoveryKeyShow", False)):
            self.assertEqual(wanted, self.allowed(name), name)

    def test_every_administrator_method_is_covered_by_the_scopes_its_rule_names(self):
        for name, rule in authorization.TABLE.items():
            if rule.access != authorization.ADMINISTRATOR or rule.human_only or rule.decide:
                continue
            for scope in rule.scopes:
                with self.subTest(name, scope=scope):
                    root = self.make()
                    self.approve([scope], root=root)
                    self.assertTrue(self.allowed(name, root))

    def test_a_wrong_password_opens_nothing_and_repeated_ones_wait(self):
        self.verdict = password_check.WRONG
        for _ in range(elevation.FREE_ATTEMPTS):
            self.refused(self.approve, "BadSecret")
        self.assertFalse(self.allowed("SetPortalUrl"))
        asked = len(self.asked)
        self.verdict = password_check.CORRECT
        with self.assertRaises(REFUSED) as caught:
            self.approve()
        self.assertEqual("org.appmage.Root1.Error.TooManyAttempts", caught.exception.get_dbus_name())
        self.assertIn("try again in 15 seconds.", str(caught.exception))
        self.assertEqual(asked, len(self.asked), "PAM is not asked while waiting")
        self.clock[0] += 16
        self.approve()
        self.assertTrue(self.allowed("SetPortalUrl"))
        self.assertEqual({}, self.root.elevation.wrong)

    def test_wrong_answers_are_forgotten_after_a_quiet_quarter_of_an_hour(self):
        self.verdict = password_check.WRONG
        for _ in range(elevation.FREE_ATTEMPTS - 1):
            self.refused(self.approve, "BadSecret")
        self.clock[0] += elevation.FORGET_SECONDS
        for _ in range(elevation.FREE_ATTEMPTS):  # a full new series before the next wait
            self.refused(self.approve, "BadSecret")
        self.refused(self.approve, "TooManyAttempts")

    def test_the_assistants_device_policy_needs_the_settings_approval(self):
        self.approve(sorted(authorization.SCOPES - {"settings.system"}))
        self.assertTrue(self.allowed("DiskFormat"))
        self.assertFalse(self.allowed("SetAiDevicePolicy"))
        self.approve(["settings.system"])
        self.assertTrue(self.allowed("SetAiDevicePolicy"))

    def test_a_second_approval_adds_to_the_root_jobs_of_the_first(self):
        first, second, third = "1" * 64, "2" * 64, "3" * 64
        self.approve(["agent.run-privileged"], digests=[first, second])
        self.assertTrue(self.root.spend_root_job(1000, first))
        self.approve(["agent.run-privileged"], digests=[third])
        self.assertEqual([False, True, True, False],
                         [self.root.spend_root_job(1000, job) for job in (first, second, third, third)])
        # What the first one named still ends when the first one does.
        self.approve(["agent.run-privileged"], digests=[first])
        self.root._root_jobs[1000][first] = (0, self.account, 0)
        self.approve(["agent.run-privileged"], digests=[second])
        self.assertEqual({second}, set(self.root._root_jobs[1000]))
        self.root.narrow_approvals(1000, {})
        self.assertEqual({}, self.root._root_jobs)

    def test_a_password_helper_that_does_not_end_is_given_up(self):
        helper = mock.MagicMock()
        helper.__enter__.return_value = helper
        helper.__exit__.return_value = False
        helper.communicate.side_effect = subprocess.TimeoutExpired("helper", 25)
        helper.wait.side_effect = subprocess.TimeoutExpired("helper", 2)
        with mock.patch.object(subprocess, "Popen", return_value=helper):
            self.assertEqual(password_check.UNAVAILABLE, password_check.verify("ravi", b"x"))
        helper.kill.assert_called_once_with()
        self.assertTrue(helper.wait.call_args_list)
        for call in helper.wait.call_args_list:
            self.assertIsNotNone(call.kwargs.get("timeout"), "never waits without a limit")

    def test_a_verifier_that_cannot_answer_is_not_a_wrong_password(self):
        self.verdict = password_check.UNAVAILABLE
        self.refused(self.approve, "OperationFailed")
        self.assertEqual({}, self.root.elevation.wrong)
        self.assertFalse(self.allowed("SetPortalUrl"))

    def test_only_an_administrators_own_session_agent_is_asked_for_a_password(self):
        self.refused(lambda: self.approve(root=self.make(admin=False)), "NotAuthorized")
        self.refused(lambda: self.approve(root=self.make(agent=False)), "NotAuthorized")
        self.assertEqual([], self.asked)

    def test_one_attempt_at_a_time_and_the_descriptor_is_closed(self):
        pipe = Pipe()
        work = self.root.elevation.begin(pipe, '{"scopes":["settings.system"]}', ":1.5")
        self.refused(self.approve, "RateLimited")
        work()
        with self.assertRaises(OSError):
            os.fstat(pipe.fd)
        self.approve()

    def test_the_password_comes_only_through_a_pipe_that_ends(self):
        with mock.patch.object(elevation, "READ_SECONDS", 0.05), mock.patch.object(elevation.read_secret, "__defaults__", (0.05,)):
            unfinished = Pipe(close=False)
            self.refused(lambda: self.approve(pipe=unfinished), "InvalidArgument")
            os.close(unfinished.writer)
        self.refused(lambda: self.approve(pipe=Pipe(b"x" * 5000)), "InvalidArgument")
        plain = types.SimpleNamespace(take=lambda: os.open("/dev/null", os.O_RDONLY))
        self.refused(lambda: self.approve(pipe=plain), "InvalidArgument")
        self.assertEqual([], self.asked)

    def test_a_request_is_typed(self):
        for request in ("", "[]", "{}", '{"scopes":[]}', '{"scopes":["A B"]}', '{"scopes":["a"],"password":"x"}',
                        '{"scopes":["a"],"digests":["zz"]}', json.dumps({"scopes": ["a"] * 33})):
            with self.subTest(request):
                self.refused(lambda: self.root.elevation.begin(Pipe(), request, ":1.5"), "InvalidArgument")

    def test_nothing_about_the_password_is_logged(self):
        self.approve()
        self.verdict = password_check.WRONG
        self.refused(self.approve, "BadSecret")
        self.assertEqual(2, self.root.log.event.call_count)
        self.assertNotIn("s3cret", repr(self.root.log.mock_calls))

    def test_the_account_is_the_one_whose_password_was_checked(self):
        def changed(*_):
            self.account = "the next account with the UID"
            return password_check.CORRECT
        self.root.elevation.verify = changed
        self.refused(self.approve, "NotAuthorized")
        self.assertFalse(self.allowed("SetPortalUrl"))

    def test_a_one_time_approval_is_used_once(self):
        self.approve(["disk.recovery-key"])
        self.assertFalse(self.allowed("SetPortalUrl"))
        self.assertTrue(self.allowed("DiskRecoveryKeyShow"))
        self.assertFalse(self.allowed("DiskRecoveryKeyShow"))

    def test_a_root_job_runs_only_what_was_approved_and_once(self):
        first, second = agent_commands.job_digest(argv=["id"]), agent_commands.job_digest(script="id\n")
        self.assertNotEqual(first, second)
        self.approve(["agent.run-privileged"], digests=[first])
        self.assertTrue(self.allowed("RunAgentTerminal"))
        self.assertFalse(self.root.spend_root_job(1000, second))
        self.assertTrue(self.root.spend_root_job(1000, first))
        self.assertFalse(self.root.spend_root_job(1000, first))
        self.approve(["agent.run-privileged"], digests=[])
        self.assertFalse(self.root.spend_root_job(1000, first))
        # Without the list: the short series the person allowed.
        self.approve(["agent.run-privileged"])
        self.assertTrue(self.root.spend_root_job(1000, first) and self.root.spend_root_job(1000, second))
        self.root.narrow_approvals(1000, {})
        self.assertFalse(self.root.spend_root_job(1000, first))

    def test_an_approval_lasts_its_time_whatever_the_clock_says(self):
        """Without SetClock: network time or the hardware clock moved it."""
        year, up, day = 365 * 86400, 0.0, 0.0
        for name, moved in (("a year back", -year), ("right", 0)):
            with self.subTest(name), mock.patch.object(authorization.time, "time", side_effect=lambda: day), \
                    mock.patch.object(authorization.time, "clock_gettime", side_effect=lambda _clock: up):
                day, up = 1_798_034_700.0, 1000.0
                self.approve(["settings.system"])
                day, up = day + moved, up + 14 * 60
                self.assertTrue(self.root.session_elevation_active(1000, ("settings.system",)))
                up += 2 * 60
                self.assertFalse(self.root.session_elevation_active(1000, ("settings.system",)))

    def test_revoking_closes_and_never_lengthens(self):
        opened = self.approve(["settings.system", "disk.manage", "disk.recovery-key"])["expiresAt"]
        revoke = lambda keep: self.root.call("SessionElevationRevoke", self.root.elevation.revoke, json.dumps(keep))  # noqa: E731
        revoke({"disk.manage": opened["disk.manage"] + 10**9, "firewall.manage": 10**15})
        self.assertEqual({"disk.manage": opened["disk.manage"]},
                         {scope: entry[0] for scope, entry in self.root._session_elevation[1000].items()})
        self.assertFalse(self.allowed("DiskRecoveryKeyShow"))
        self.assertFalse(self.allowed("FirewallConfigure"))
        self.assertTrue(self.allowed("DiskFormat"))
        revoke({})
        self.assertFalse(self.allowed("DiskFormat"))


if __name__ == "__main__":
    unittest.main()
