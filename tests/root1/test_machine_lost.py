"""Root1 MachineLostLock (machine-groups-and-sync.md §22.2, disk-encryption-and-home-storage.md §5.6).

When the portal tells the machine agent its account reported this computer lost, Root1, in order and
each step even if an earlier one failed: locks the screen of everybody signed in; on a
protected install wipes the drive's TPM2 slot and records `lost` (the next startup needs the
recovery key); and powers off after a one-minute notice, once per report. `homectl lock-all` is
gone (no LUKS homes). Gated by its own polkit action org.appmage.machine-lost.lock (a review,
2026-12-13): only the machine agent (appmage-agent) passes without a prompt; an active local
administrator gets an interactive auth_admin prompt; nothing else. It takes no input.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from dbus_isolation import FakeDBusException, fake_dbus_module, isolate, restore  # noqa: E402

sys.modules.setdefault("dbus", fake_dbus_module())
from appmage_dbus_server import machine_agent  # noqa: E402
from appmage_dbus_server import disk_protection  # noqa: E402
from appmage_dbus_server import people_sessions  # noqa: E402
from disk_fakes import FakeLuks, make_disk  # noqa: E402
from root1_call import Root  # noqa: E402

_patches = []


def setUpModule():
    isolate(_patches)


def tearDownModule():
    restore(_patches)


PEOPLE = [{"session": "3", "uid": 1000, "user": "ann", "seat": "seat0"}, {"session": "7", "uid": 1001, "user": "bo", "seat": None},
          {"session": "9", "uid": 1002, "user": "cy", "seat": None},
          {"session": "c1", "uid": 953, "user": "greeter", "seat": "seat0"}]


def lock_of(user):
    return ["systemctl", f"--machine={user}@.host", "--user", "start", "os-shell-lock.service"]


class MachineLostLockTests(unittest.TestCase):
    def _ops(self, *, fail=(), encrypted=True, disk=True):
        def answer(args, **options):
            if args[:2] == ["loginctl", "list-sessions"]:
                if "loginctl" in fail:
                    raise subprocess.CalledProcessError(1, args)
                return subprocess.CompletedProcess(args, 0, json.dumps(PEOPLE), "")
            if args[0] == "loginctl":
                return subprocess.CompletedProcess(args, 0, "tty\n" if args[2] == "9" else "wayland\n", "")
            self.order.append(list(args))
            if "slow" in fail:
                raise subprocess.TimeoutExpired(args, options["timeout"])
            return subprocess.CompletedProcess(args, 1 if "lock" in fail else 0, "", "")
        patcher = mock.patch.object(people_sessions.subprocess, "run", side_effect=answer)
        patcher.start()
        self.addCleanup(patcher.stop)
        service = mock.Mock(spec=["run_command", "disk_protection", "sender_uid"])
        order = []
        self.order = order

        def run(args, timeout=300):
            order.append(list(args))
            if args[0] in fail:
                raise FakeDBusException(f"{args[0]} failed")
            return ""
        service.run_command.side_effect = run
        if disk:
            self.luks = FakeLuks(order=order, fail=fail)
            self.dp, self._tmp = make_disk(self, service, self.luks, encrypted=encrypted)
            service.disk_protection = self.dp
        else:
            service.disk_protection = None
        return machine_agent.MachineAgentOperations(service), service

    def test_locks_sessions_wipes_automatic_unlock_records_lost_and_powers_off(self):
        ops, service = self._ops()
        root = Root(agent=False)
        result = json.loads(root.call("MachineLostLock", ops.lost_lock))
        self.assertEqual(root.asked, [("org.appmage.machine-lost.lock", False)])
        tools = [c[0] for c in self.order]
        self.assertCountEqual(self.order[:2], [lock_of("ann"), lock_of("bo")], "the desktops, not the login screen or a remote shell")
        self.assertEqual(self.order[2][:2], ["systemd-cryptenroll", "--wipe-slot=tpm2"])
        self.assertEqual(self.order[3][:3], ["shutdown", "--poweroff", "+1"])
        self.assertIn(disk_protection.LOST_POWEROFF_MESSAGE, self.order[3])
        self.assertNotIn("homectl", tools, "homectl lock-all is gone (§5.6 step 4)")
        self.assertEqual(result, {"ok": True, "sessions": "locked", "tpm": "wiped", "poweroff": "scheduled"})
        lost = self.dp.read_state()["lost"]
        self.assertEqual(lost["by"], "portal")
        self.assertIsInstance(lost["at"], int)

    def test_report_lost_waits_for_a_reseal_in_progress(self):
        # The boot re-seal and Root1's re-seal hold the same lock: the TPM2 wipe comes after a
        # re-seal in progress (and so wipes its new slot), never interleaved with it (§5.6).
        import threading
        import appmage_disk_protection as shared
        ops, _service = self._ops()
        finished = threading.Event()
        with shared.state_lock(self.dp.lock_dir):
            worker = threading.Thread(target=lambda: (ops.lost_lock(":1.7"), finished.set()))
            worker.start()
            self.assertFalse(finished.wait(0.5), "Report lost ran while the lock was held")
            self.assertFalse(any(c[0] == "systemd-cryptenroll" for c in self.order))
        worker.join(10)
        self.assertTrue(finished.is_set())
        self.assertIn("lost", self.dp.read_state())

    def test_the_lost_state_is_written_before_the_power_off(self):
        ops, _service = self._ops()
        seen = {}
        real = self.dp.tool

        def tool(step, args, **kwargs):
            if step == "lost-poweroff":
                seen["lost"] = self.dp.read_state().get("lost")
            return real(step, args, **kwargs)
        with mock.patch.object(self.dp, "tool", side_effect=tool):
            ops.lost_lock(":1.7")
        self.assertIsNotNone(seen["lost"])

    def test_a_second_report_does_not_reschedule_the_power_off(self):
        ops, _service = self._ops()
        json.loads(ops.lost_lock(":1.7"))
        first_at = self.dp.read_state()["lost"]["at"]
        self.order.clear()
        result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual(result["poweroff"], "skipped")
        self.assertTrue(result["ok"])
        self.assertFalse(any(c[0] == "shutdown" for c in self.order), self.order)
        self.assertEqual(self.dp.read_state()["lost"]["at"], first_at)

    def test_an_unencrypted_computer_only_locks_its_sessions(self):
        ops, _service = self._ops(encrypted=False)
        result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual(result, {"ok": True, "sessions": "locked", "tpm": "not-encrypted", "poweroff": "skipped"})
        self.assertCountEqual(self.order, [lock_of("ann"), lock_of("bo")])

    def test_refused_without_authorization_and_nothing_runs(self):
        ops, _service = self._ops()
        for root in (Root(admin=False), Root(agent=False, polkit=False)):
            with self.assertRaises(FakeDBusException):
                root.call("MachineLostLock", ops.lost_lock)
        self.assertEqual(self.order, [])

    def test_a_failed_step_does_not_skip_the_others(self):
        for step in ("loginctl", "lock", "slow"):  # who is signed in can't be read; a screen did not lock, or not in time
            with self.subTest(step=step):
                ops, _service = self._ops(fail=(step,))
                result = json.loads(ops.lost_lock(":1.7"))
                self.assertEqual((result["sessions"], result["tpm"], result["poweroff"]), ("failed", "wiped", "scheduled"))
                self.assertFalse(result["ok"])

        ops, _service = self._ops(fail=("systemd-cryptenroll",))
        result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual((result["sessions"], result["tpm"], result["poweroff"]), ("locked", "failed", "scheduled"))
        self.assertFalse(result["ok"])
        self.assertIsNotNone(self.dp.read_state().get("lost"))

        ops, _service = self._ops(fail=("shutdown",))
        result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual((result["sessions"], result["tpm"], result["poweroff"]), ("locked", "wiped", "skipped"))
        self.assertTrue(result["ok"])

    def test_a_crashing_disk_step_is_reported_not_raised(self):
        ops, _service = self._ops()
        with mock.patch.object(self.dp, "lost", side_effect=RuntimeError("boom")):
            result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual((result["sessions"], result["tpm"], result["poweroff"]), ("locked", "failed", "skipped"))
        ops, _service = self._ops(disk=False)
        self.assertEqual(json.loads(ops.lost_lock(":1.7"))["tpm"], "failed")

    def test_dbus_method_and_rootctl_command(self):
        server = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        self.assertIn("def MachineLostLock(self, sender=None):", server)
        self.assertIn("return self.machine_agent.lost_lock(sender)", server)
        rootctl = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-rootctl").read_text()
        self.assertIn('command == "machine-lost-lock" and len(args) == 1', rootctl)
        self.assertIn("api.MachineLostLock(timeout=60)", rootctl)
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/machine_agent.py").read_text()
        self.assertNotIn("lock-all", source)



POLKIT = ROOT / "mkosi.extra/usr/share/polkit-1"


def evaluate_rule(rule_path, action, user, groups=()):
    """Run a polkit rules file under node with a minimal polkit stand-in."""
    import shutil
    import subprocess
    node = shutil.which("node")
    if node is None:
        raise unittest.SkipTest("node unavailable")
    script = """
const fs = require('fs');
const rules = [];
const polkit = { Result: { YES: 'yes', NO: 'no', AUTH_ADMIN: 'auth_admin', AUTH_ADMIN_KEEP: 'auth_admin_keep', NOT_HANDLED: null }, addRule: f => rules.push(f), log: () => {} };
eval(fs.readFileSync(process.argv[1], 'utf8'));
const [action, user, groups] = [process.argv[2], process.argv[3], JSON.parse(process.argv[4])];
const subject = { user, local: true, active: true, isInGroup: g => groups.includes(g) };
let result = null;
for (const rule of rules) { result = rule({ id: action }, subject); if (result !== null && result !== undefined) break; }
process.stdout.write(JSON.stringify(result ?? null));
"""
    out = subprocess.run([node, "-e", script, str(rule_path), action, user, json.dumps(list(groups))],
                         capture_output=True, text=True, check=True, timeout=30).stdout
    return json.loads(out)


class MachineLostPolkitTests(unittest.TestCase):
    ACTION = "org.appmage.machine-lost.lock"
    RULE = POLKIT / "rules.d/31-appmage-machine-lost.rules"

    def test_the_action_defaults_are_interactive_admin_for_an_active_session_only(self):
        import re
        policy = (POLKIT / "actions/org.appmage.subsystem.policy").read_text()
        block = re.search(r'<action id="org\.appmage\.machine-lost\.lock">(.*?)</action>', policy, re.S)
        self.assertIsNotNone(block, "dedicated action missing")
        body = block.group(1)
        self.assertIn("<allow_any>no</allow_any>", body)
        self.assertIn("<allow_inactive>no</allow_inactive>", body)
        self.assertIn("<allow_active>auth_admin</allow_active>", body)

    def test_only_the_machine_agent_passes_without_a_prompt(self):
        self.assertEqual(evaluate_rule(self.RULE, self.ACTION, "appmage-agent"), "yes")
        self.assertIsNone(evaluate_rule(self.RULE, self.ACTION, "meera", ["wheel"]), "an admin falls through to the interactive default")
        self.assertIsNone(evaluate_rule(self.RULE, self.ACTION, "guest"))
        self.assertIsNone(evaluate_rule(self.RULE, "org.appmage.remote-session.control", "appmage-agent"))

    def test_the_session_agent_rule_does_not_cover_the_lock(self):
        # Root1's table lets a session agent through only on rule 35; the lock is not on it.
        rule = POLKIT / "rules.d/35-appmage-session-agent.rules"
        self.assertNotIn("machine-lost", rule.read_text())

    def test_the_remote_session_rule_is_not_widened(self):
        rule = POLKIT / "rules.d/30-appmage-remote-session.rules"
        self.assertNotIn("machine-lost", rule.read_text())
        self.assertIsNone(evaluate_rule(rule, self.ACTION, "appmage-agent"))
        self.assertIsNone(evaluate_rule(rule, self.ACTION, "meera", ["wheel"]))

    def test_lock_failure_text_never_leaves_root1(self):
        ops, service = MachineLostLockTests._ops(self, fail=("loginctl", "systemd-cryptenroll", "shutdown"))
        result = json.loads(ops.lost_lock(":1.7"))
        self.assertEqual(set(result), {"ok", "sessions", "tpm", "poweroff"})
        self.assertNotIn("failed (exit", json.dumps(result))
        self.assertNotIn("loginctl failed", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
