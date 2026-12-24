"""Mesh in Root1: FirewallSetMeshAcl validation, rendering and caller
identity; MeshSetEnabled/MeshLeave gating. The nft ruleset is checked by the
real nft against the kernel inside a throwaway unprivileged network namespace
when ``unshare`` and ``nft`` are available (never on the host's own tables)."""
from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import authorization, mesh  # noqa: E402
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import Root, administrator  # noqa: E402
from appmage_dbus_server.mesh import MeshOperations, render_mesh_ruleset, validate_acl  # noqa: E402

DBusException = mesh.dbus.exceptions.DBusException  # whichever dbus mesh.py bound (real, or another test's fake)


def dbus_name(error):
    return error.get_dbus_name() if hasattr(error, "get_dbus_name") else getattr(error, "name", "")


def acl(*tuples):
    return {"tuples": [dict(zip(("src", "proto", "ports"), t)) for t in tuples]}


class FakeService:
    def __init__(self, uid=961, pid=4242):
        self.uid, self.pid = uid, pid
        self.ran = []
        self.log = mock.Mock()

    def sender_uid(self, _sender): return self.uid
    def sender_pid(self, _sender): return self.pid
    def run_command(self, args, timeout=300): self.ran.append(args); return ""


class MeshAclTests(unittest.TestCase):
    def test_only_typed_mesh_host_tuples_are_accepted(self):
        ok = validate_acl(acl(("100.64.0.2/32", "tcp", "445"), ("fd9d:f7b6:ba59::2/128", "udp", "41700-41799"), ("100.64.0.3/32", "icmp", "")))
        self.assertEqual(len(ok), 3)
        for bad in [
            acl(("100.64.0.0/24", "tcp", "22")),          # not one host
            acl(("192.168.1.5/32", "tcp", "22")),         # not a mesh address
            acl(("2001:db8::1/128", "tcp", "22")),        # global v6
            acl(("100.64.0.2/32", "sctp", "22")),
            acl(("100.64.0.2/32", "tcp", "0")),
            acl(("100.64.0.2/32", "tcp", "22-21")),
            acl(("100.64.0.2/32", "tcp", "22; drop")),    # no syntax smuggling
            acl(("100.64.0.2/32", "icmp", "8")),
            {"tuples": [{"src": "100.64.0.2/32", "proto": "tcp", "ports": "22", "extra": 1}]},
            {"tuples": [], "rules": "flush ruleset"},
            {"tuples": [{"src": "100.64.0.2/32", "proto": "tcp", "ports": "1"}] * 0 + [{}]},
        ]:
            with self.assertRaises(ValueError, msg=json.dumps(bad)):
                validate_acl(bad)
        with self.assertRaises(ValueError):
            validate_acl({"tuples": [{"src": f"100.64.{i // 250}.{i % 250 + 1}/32", "proto": "tcp", "ports": "1"} for i in range(4097)]})

    def test_ruleset_is_deterministic_its_own_table_and_default_drop(self):
        t = validate_acl(acl(("100.64.0.2/32", "tcp", "445"), ("fd9d:f7b6:ba59::2/128", "udp", "41700-41799")))
        rules = render_mesh_ruleset(t)
        self.assertEqual(rules, render_mesh_ruleset(list(reversed(t))))
        self.assertIn("destroy table inet appmage_mesh", rules)
        self.assertNotIn("inet appmage ", rules.replace("inet appmage_mesh", ""))
        self.assertIn("set tcp4 { type ipv4_addr . inet_service; flags interval; elements = { 100.64.0.2 . 445 }; }", rules)
        self.assertIn("elements = { fd9d:f7b6:ba59::2 . 41700-41799 }", rules)
        self.assertIn("ip6 saddr . udp dport @udp6 accept", rules)
        self.assertTrue(rules.rstrip().splitlines()[-6].strip() == "drop", "the input chain ends in drop")
        self.assertIn('iifname "amesh0" drop', rules, "no forwarding out of the mesh")
        self.assertNotIn("\n    icmp type echo-request accept", rules, "ICMP follows policy, not a blanket accept")
        ping = render_mesh_ruleset(validate_acl(acl(("100.64.0.3/32", "icmp", ""))))
        self.assertIn("set icmp4 { type ipv4_addr; elements = { 100.64.0.3 }; }", ping)
        self.assertIn("ip saddr @icmp4 icmp type echo-request accept", ping)
        empty = render_mesh_ruleset([])
        self.assertNotIn("elements", empty)

    @unittest.skipUnless(shutil.which("unshare") and shutil.which("nft"), "needs unshare and nft")
    def test_real_nft_accepts_the_ruleset_in_a_private_netns(self):
        t = validate_acl(acl(("100.64.0.2/32", "tcp", "445"), ("100.64.0.2/32", "udp", "41700-41799"), ("fd9d:f7b6:ba59::2/128", "tcp", "22"), ("100.64.0.3/32", "icmp", ""), ("fd9d:f7b6:ba59::3/128", "icmp", "")))
        with tempfile.NamedTemporaryFile("w", suffix=".nft") as f:
            f.write(render_mesh_ruleset(t))
            f.flush()
            # Apply twice (destroy + recreate is idempotent), then list: only in the throwaway namespace.
            run = subprocess.run(["unshare", "-rn", "sh", "-c", 'nft -f "$0" && nft -f "$0" && nft list table inet appmage_mesh', f.name], capture_output=True, text=True, timeout=30)
        if run.returncode != 0 and "Operation not permitted" in run.stderr:
            self.skipTest("unprivileged namespaces unavailable")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("100.64.0.2 . 445", run.stdout)
        self.assertIn("41700-41799", run.stdout)
        self.assertIn("100.64.0.3", run.stdout)


class MeshCallerTests(unittest.TestCase):
    MESHD = ("/usr/bin/appmage-meshd", "0::/system.slice/appmage-meshd.service\n", 1)

    def _ops(self, uid=961, exe="/usr/bin/appmage-meshd", cgroup="0::/system.slice/appmage-meshd.service\n", parent=None):
        """The caller is pid 4242 (exe, cgroup), its parent pid 4000 (`parent`, default meshd)."""
        svc = FakeService(uid=uid)
        ops = MeshOperations(svc)
        real_path = pathlib.Path
        procs = {"4242": (exe, cgroup, 4000), "4000": parent or self.MESHD}

        def fake_path(p):
            p = str(p)
            parts = p.split("/")
            if len(parts) == 4 and parts[1] == "proc" and parts[2] in procs:
                pexe, pcgroup, ppid = procs[parts[2]]
                m = mock.Mock()
                m.resolve.return_value = real_path(pexe)
                m.read_text.return_value = pcgroup if parts[3] == "cgroup" else f"Name:\tx\nPPid:\t{ppid}\n"
                return m
            return real_path(p)

        return svc, ops, fake_path

    def _set(self, uid=961, **kw):
        svc, ops, fake_path = self._ops(uid=uid, **kw)
        with mock.patch.object(mesh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)), \
             mock.patch.object(mesh.pathlib, "Path", side_effect=fake_path), \
             mock.patch.object(MeshOperations, "apply") as apply:
            try:
                out = ops.set_acl(json.dumps(acl(("100.64.0.2/32", "tcp", "22"))), ":1.5")
            except DBusException as e:
                return svc, None, e, apply
        return svc, out, None, apply

    def test_only_the_meshd_process_sets_the_acl(self):
        svc, out, err, apply = self._set()
        self.assertIsNone(err)
        apply.assert_called_once()
        for kw in [dict(uid=1000), dict(exe="/usr/bin/python3"), dict(cgroup="0::/user.slice/x.scope\n"),
                   dict(exe="/usr/bin/busctl", parent=("/usr/bin/bash", self.MESHD[1], 1)),
                   dict(exe="/usr/bin/busctl", parent=("/usr/bin/appmage-meshd", "0::/user.slice/x.scope\n", 1)),
                   dict(exe="/usr/bin/busctl", cgroup="0::/user.slice/x.scope\n"),
                   dict(exe="/usr/bin/busctl", uid=1000)]:
            svc, out, err, apply = self._set(**kw)
            self.assertIsNotNone(err, kw)
            self.assertIn("NotAuthorized", dbus_name(err))
            apply.assert_not_called()

    def test_meshd_calls_through_busctl_it_runs(self):
        # meshd's kernel/root1.rs calls Root1 by running busctl: the sender is busctl, its parent meshd.
        svc, out, err, apply = self._set(exe="/usr/bin/busctl")
        self.assertIsNone(err)
        apply.assert_called_once()

    def test_invalid_acl_changes_nothing(self):
        svc, ops, fake_path = self._ops()
        with mock.patch.object(mesh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)), \
             mock.patch.object(mesh.pathlib, "Path", side_effect=fake_path), \
             mock.patch.object(MeshOperations, "apply") as apply:
            with self.assertRaises(DBusException) as e:
                ops.set_acl('{"tuples":[{"src":"0.0.0.0/0","proto":"tcp","ports":"22"}]}', ":1.5")
        self.assertIn("InvalidArgument", dbus_name(e.exception))
        apply.assert_not_called()

    def test_enable_and_leave_are_admin_actions_meshd_cannot_take(self):
        with mock.patch.object(mesh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)):
            svc = FakeService(uid=961)
            with self.assertRaises(DBusException):
                MeshOperations(svc).set_enabled(False, ":1.5")
            with self.assertRaises(DBusException):
                MeshOperations(svc).leave(":1.5")
            admin = FakeService(uid=1000)
            ops = MeshOperations(admin)
            tmp = pathlib.Path(tempfile.mkdtemp())
            self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
            with mock.patch.object(MeshOperations, "control", return_value={"ok": True, "state": "disabled"}) as control, \
                 mock.patch.object(MeshOperations, "_systemctl", return_value=mock.Mock(returncode=0)), \
                 mock.patch.object(mesh, "INTENT_FILE", tmp / "mesh-admin" / "intent.json"), \
                 mock.patch.object(mesh, "SWITCH_FILE", tmp / "mesh-switch.json"), \
                 mock.patch.object(MeshOperations, "apply") as apply:
                self.assertEqual(json.loads(ops.set_enabled(False, ":1.9"))["state"], "disabled")
                control.assert_called_with({"type": "mesh-set-enabled", "enabled": False})
                apply.assert_called_with([])
                ops.leave(":1.9")
                control.assert_called_with({"type": "mesh-leave"})


    def test_the_table_gates_the_acl_the_switch_and_leaving(self):
        with mock.patch.object(authorization.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)):
            meshd = Root(uid=961, agent=False, admin=False)
            meshd.call("FirewallSetMeshAcl", lambda *_: None, "{}")
            self.assertEqual(meshd.asked, [("org.appmage.mesh.manage", False)])
            for name, arguments in (("MeshSetEnabled", (False,)), ("MeshLeave", ())):
                with self.assertRaises(authorization.dbus.exceptions.DBusException):
                    meshd.call(name, self.fail, *arguments)
                with self.assertRaises(authorization.dbus.exceptions.DBusException):
                    Root().call(name, self.fail, *arguments)
                administrator().call(name, lambda *_: None, *arguments)
            with self.assertRaises(authorization.dbus.exceptions.DBusException):
                administrator().call("FirewallSetMeshAcl", self.fail, "{}")


class MeshDetachedCallTests(unittest.TestCase):
    """Leave and the switch wait on meshd off the main loop: meshd calls FirewallSetMeshAcl back
    meanwhile, and a main loop blocked on meshd deadlocked both until the control timeout."""

    def _ops(self):
        import queue
        posted = queue.Queue()
        ops = MeshOperations(FakeService(uid=1000))
        real = MeshOperations.run_detached
        ops.run_detached = lambda work, reply, error: real(work, reply, error, post=posted.put)
        return ops, posted

    def test_leave_returns_at_once_and_meshds_callback_is_served_while_it_waits(self):
        import threading
        ops, posted = self._ops()
        acl_served = threading.Event()

        def control(request, timeout=10):
            # meshd tears the interface down and needs Root1 to set the ACL before it answers.
            self.assertTrue(acl_served.wait(5), "Root1's main loop never served meshd's callback")
            return {"ok": True, "state": "enrolling"}

        replies, errors = [], []
        with mock.patch.object(MeshOperations, "control", side_effect=control):
            ops.leave_async(":1.9", replies.append, errors.append)
            # Back on the main loop at once: meshd's FirewallSetMeshAcl is handled here.
            acl_served.set()
            posted.get(timeout=5)()
        self.assertEqual(errors, [])
        self.assertEqual(json.loads(replies[0]), {"ok": True, "state": "enrolling"})

    def test_switch_off_answers_from_the_worker_and_failures_go_to_error(self):
        ops, posted = self._ops()
        tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        replies, errors = [], []
        with mock.patch.object(mesh, "INTENT_FILE", tmp / "intent.json"), \
             mock.patch.object(mesh, "SWITCH_FILE", tmp / "mesh-switch.json"), \
             mock.patch.object(MeshOperations, "control", side_effect=OSError("down")), \
             mock.patch.object(MeshOperations, "_systemctl", return_value=mock.Mock(returncode=0)), \
             mock.patch.object(MeshOperations, "apply") as apply:
            ops.set_enabled_async(False, ":1.9", replies.append, errors.append)
            posted.get(timeout=5)()
            apply.assert_called_once_with([])
            with mock.patch.object(MeshOperations, "control", side_effect=OSError("down")):
                ops.leave_async(":1.9", replies.append, errors.append)
                posted.get(timeout=5)()
        self.assertEqual(json.loads(replies[0])["state"], "disabled")
        self.assertEqual(len(errors), 1)
        self.assertIn("OperationFailed", dbus_name(errors[0]))

    def test_an_unauthorized_caller_is_refused_before_any_work_starts(self):
        with mock.patch.object(mesh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)):
            ops = MeshOperations(FakeService(uid=961))
            started = []
            ops.run_detached = lambda *a: started.append(a)
            with self.assertRaises(DBusException):
                ops.leave_async(":1.5", None, None)
            with self.assertRaises(DBusException):
                ops.set_enabled_async(True, ":1.5", None, None)
            self.assertEqual(started, [])


class FakeUnit:
    """systemctl for appmage-meshd.service: is-enabled/is-active answer from the state, the rest change it."""
    def __init__(self, enabled=False, active=False):
        self.enabled, self.active, self.calls = enabled, active, []

    def __call__(self, *args):
        self.calls.append(args)
        verb = args[0]
        if verb == "is-enabled":
            return mock.Mock(returncode=0 if self.enabled else 1, stdout="", stderr="")
        if verb == "is-active":
            return mock.Mock(returncode=0 if self.active else 3, stdout="", stderr="")
        if verb == "enable":
            self.enabled = True
            self.active = self.active or "--now" in args
        if verb == "disable":
            self.enabled = False
            self.active = self.active and "--now" not in args
        return mock.Mock(returncode=0, stdout="", stderr="")

    def changes(self):
        return [c for c in self.calls if c[0] not in ("is-enabled", "is-active")]


class MeshBootReconcileTests(unittest.TestCase):
    """The unit follows the administrator's last choice; with none, it runs while this computer
    is joined to an account (P1-AC2: joining enrols with no further step)."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.intent = self.dir / "mesh-admin" / "intent.json"
        self.joined = self.dir / "agent-config.json"
        self.switch = self.dir / "mesh-switch.json"
        patches = [mock.patch.object(mesh, "INTENT_FILE", self.intent), mock.patch.object(mesh, "JOINED_FILE", self.joined),
                   mock.patch.object(mesh, "SWITCH_FILE", self.switch)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def run_reconcile(self, unit, reason="boot"):
        ops = MeshOperations(FakeService(uid=0))
        with mock.patch.object(MeshOperations, "_systemctl", side_effect=unit), \
             mock.patch.object(MeshOperations, "apply") as apply:
            out = ops.reconcile(reason)
        return out, apply

    def test_the_administrators_switch_is_published_for_sessions_to_read(self):
        # Open point 1 (run 5): Root1 stops meshd when the administrator turns the mesh off, so
        # Settings and the tile could only say "Not running". The choice (and nothing else) is
        # published world-readable, so a session shows "Off".
        import stat
        ops = MeshOperations(FakeService(uid=1000))
        with mock.patch.object(MeshOperations, "control", return_value={"ok": True, "state": "disabled"}), \
             mock.patch.object(MeshOperations, "_systemctl", return_value=mock.Mock(returncode=0)), \
             mock.patch.object(MeshOperations, "apply"):
            ops.set_enabled(False, ":1.9")
            self.assertEqual(json.loads(self.switch.read_text()), {"enabled": False})
            self.assertEqual(stat.S_IMODE(self.switch.stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(self.intent.parent.stat().st_mode), 0o700, "the intent itself stays root-only")
            ops.set_enabled(True, ":1.9")
            self.assertEqual(json.loads(self.switch.read_text()), {"enabled": True})
        # At boot it is published again from the intent, and removed when there is no choice.
        self.switch.unlink()
        self.joined.write_text("{}")
        self.run_reconcile(FakeUnit(enabled=True, active=True))
        self.assertEqual(json.loads(self.switch.read_text()), {"enabled": True})
        self.intent.unlink()
        self.run_reconcile(FakeUnit())
        self.assertFalse(self.switch.exists(), "no administrator choice: nothing published")

    def test_no_choice_follows_the_account_join(self):
        unit = FakeUnit()
        out, apply = self.run_reconcile(unit)
        self.assertEqual(out, {"ok": True, "desired": False, "source": "joined", "changed": False, "reason": "boot"})
        self.assertEqual(unit.changes(), [], "nothing to do: not joined and off")
        self.joined.write_text("{}")
        out, _ = self.run_reconcile(unit, "joined")
        self.assertEqual((out["desired"], out["changed"]), (True, True))
        self.assertEqual(unit.changes(), [("enable", "--now", "--no-block")])
        self.joined.unlink()
        out, apply = self.run_reconcile(unit, "left-account")
        self.assertEqual((out["desired"], out["changed"]), (False, True))
        self.assertEqual(unit.changes()[-1], ("disable", "--now", "--no-block"))
        apply.assert_called_once_with([])

    def test_the_administrators_choice_wins_over_the_join(self):
        self.joined.write_text("{}")
        self.intent.parent.mkdir(parents=True)
        self.intent.write_text(json.dumps({"enabled": False}))
        unit = FakeUnit(enabled=True, active=True)  # e.g. a preset or a hand edit turned it back on
        out, apply = self.run_reconcile(unit)
        self.assertEqual((out["desired"], out["source"], out["changed"]), (False, "administrator", True))
        self.assertFalse(unit.enabled or unit.active)
        apply.assert_called_once_with([])
        self.intent.write_text(json.dumps({"enabled": True}))
        out, _ = self.run_reconcile(unit)
        self.assertEqual((out["desired"], out["source"]), (True, "administrator"))
        self.assertTrue(unit.enabled and unit.active)
        self.joined.unlink()  # in no account: "on" no longer counts
        out, _ = self.run_reconcile(unit, "left-account")
        self.assertEqual((out["desired"], out["source"]), (False, "joined"))
        self.assertFalse(unit.enabled or unit.active)

    def test_already_right_is_left_alone_and_a_damaged_choice_is_ignored(self):
        self.joined.write_text("{}")
        unit = FakeUnit(enabled=True, active=True)
        out, _ = self.run_reconcile(unit)
        self.assertEqual((out["desired"], out["changed"]), (True, False))
        self.assertEqual(unit.changes(), [])
        self.joined.unlink()
        unit = FakeUnit(enabled=False, active=True)  # disabled by hand but still running: stopped
        self.assertTrue(self.run_reconcile(unit)[0]["changed"])
        self.assertFalse(unit.active)
        self.joined.write_text("{}")
        unit = FakeUnit(enabled=True, active=False)  # enabled but crashed or stopped: started again
        self.assertTrue(self.run_reconcile(unit)[0]["changed"])
        self.assertTrue(unit.active)
        self.intent.parent.mkdir(parents=True)
        for bad in ["{", "[]", json.dumps({"enabled": "yes"})]:
            self.intent.write_text(bad)
            out, _ = self.run_reconcile(FakeUnit(enabled=True, active=True))
            self.assertEqual(out["source"], "joined", bad)

    def test_a_failing_systemctl_never_breaks_root1(self):
        def broken(*args):
            raise OSError("no systemd")
        out, _ = self.run_reconcile(broken)
        self.assertFalse(out["ok"])
        self.assertIn("no systemd", out["error"])

    def test_turning_it_on_or_off_records_the_choice_root_only(self):
        ops = MeshOperations(FakeService(uid=1000))
        with mock.patch.object(mesh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=961)), \
             mock.patch.object(MeshOperations, "control", return_value={"ok": True, "state": "disabled"}), \
             mock.patch.object(MeshOperations, "_systemctl", return_value=mock.Mock(returncode=0)), \
             mock.patch.object(MeshOperations, "apply"):
            ops.set_enabled(False, ":1.9")
            self.assertEqual(json.loads(self.intent.read_text())["enabled"], False)
            self.assertEqual(self.intent.parent.stat().st_mode & 0o777, 0o700)
            self.assertEqual(self.intent.stat().st_mode & 0o777, 0o600)
            ops.set_enabled(True, ":1.9")
            self.assertEqual(json.loads(self.intent.read_text())["enabled"], True)

    def test_leaving_the_account_asks_the_mesh_to_follow(self):
        from appmage_dbus_server import machine_agent
        svc = FakeService(uid=0)
        svc.is_session_agent = lambda sender: False
        svc.mesh = mock.Mock()
        ops = machine_agent.MachineAgentOperations(svc)
        with mock.patch.object(machine_agent, "STATE", self.dir / "agent"), \
             mock.patch.object(machine_agent, "MARKER", self.dir / "marker"):
            ops.clear(":1.9")
        svc.mesh.reconcile.assert_called_once_with("left-account")
        self.assertIn(["systemctl", "stop", "appmage-machine-agent.service"], svc.ran)

    def test_root1_reconciles_at_start_and_on_join_and_leave(self):
        server = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        self.assertIn("GLib.idle_add(self.mesh.reconcile_at_start)", server)
        agent = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/machine_agent.py").read_text()
        self.assertIn('self._mesh_reconcile("joined")', agent)
        self.assertIn('self._mesh_reconcile("left-account")', agent)


if __name__ == "__main__":
    unittest.main()
