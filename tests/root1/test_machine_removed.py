"""Root1 MachineRemoved: the account removed this computer (agent-connection-protocol.md, de-enroll-machine)."""
from __future__ import annotations

import json
import pathlib
import types
import unittest
from unittest import mock

import test_machine_enrollment_account as enrollment
from appmage_dbus_server import authorization, machine_agent, mesh
from root1_call import Root, administrator, denied
from test_machine_lost import POLKIT, evaluate_rule

ACTION = "org.appmage.machine-removed.clear"


class MachineRemovedTests(unittest.TestCase):
    def setUp(self):
        enrollment.MachineEnrollmentAccountTests.setUp(self)
        self.addCleanup(self.tmp.cleanup)
        patch = mock.patch.object(machine_agent, "INSTALL_JOIN_APPROVAL", self.base / "install-join-approval.json")
        patch.start()
        self.addCleanup(patch.stop)
        self.mesh = types.SimpleNamespace(answer={"ok": True}, asked=[], off=True)
        self.mesh.is_off = lambda: self.mesh.off
        self.mesh.reconcile = lambda reason: self.mesh.asked.append(reason) or self.mesh.answer
        self.service.mesh = self.mesh
        self.ops.write_enrollment(enrollment.config("sub-a"), "t1")
        self.service.commands.clear()
        self.mesh.asked.clear()

    def left(self):
        return sorted(str(p.relative_to(self.base)) for p in self.base.rglob("*") if p.is_file())

    def removed(self):
        return json.loads(self.ops.removed(":1.9"))

    def test_everything_goes_and_the_agent_keeps_running_to_answer(self):
        (self.base / "letter.odt").write_text("mine")
        self.assertEqual({"ok": True, "failed": []}, self.removed())
        self.assertEqual(["letter.odt", "machine-removed.json"], self.left())
        self.assertEqual({"machineId": "m-1"}, json.loads((self.base / "machine-removed.json").read_text()))
        self.assertEqual(0o644, (self.base / "machine-removed.json").stat().st_mode & 0o777)
        self.assertEqual(["removed-by-account"], self.mesh.asked)
        self.assertEqual([], self.service.commands, "the agent's service is not stopped")

    def test_a_step_that_fails_is_named_and_a_repeat_finishes(self):
        real = pathlib.Path.unlink

        def broken(path, *args, **more):
            if path.name == "agent-token":
                raise PermissionError(1, "no")
            return real(path, *args, **more)
        with mock.patch.object(pathlib.Path, "unlink", broken):
            self.assertEqual({"ok": False, "failed": ["enrolment"]}, self.removed())
        self.mesh.answer = {"ok": False}
        self.assertEqual({"ok": False, "failed": ["mesh"]}, self.removed())
        self.mesh.answer, self.mesh.off = {"ok": True}, False
        self.assertEqual({"ok": False, "failed": ["mesh"]}, self.removed(), "told to stop, but still running")
        self.mesh.off = True
        self.assertEqual({"ok": True, "failed": []}, self.removed())
        self.assertEqual(["machine-removed.json"], self.left())
        self.assertEqual({"machineId": "m-1"}, json.loads((self.base / "machine-removed.json").read_text()), "a repeat keeps the record")

    def test_leaving_here_records_it_too_and_a_join_ends_the_record(self):
        self.ops.clear(":1.9")
        self.assertEqual(["machine-removed.json"], self.left())
        self.ops.write_enrollment(enrollment.config("sub-b", machine="m-2"), "t2")
        self.assertFalse((self.base / "machine-removed.json").exists())

    def test_a_full_disk_stops_a_removal_before_anything_is_gone_and_never_a_person_who_leaves(self):
        before = self.left()
        with mock.patch.object(machine_agent, "_write_atomic", side_effect=OSError(28, "No space left on device")):
            self.assertEqual({"ok": False, "failed": ["enrolment"]}, self.removed())
            self.assertEqual(before, self.left())
            self.assertEqual({"ok": True}, json.loads(self.ops.clear(":1.9")))
        self.assertEqual([], self.left())

    def test_the_mesh_goes_off_also_when_an_administrator_had_switched_it_off_and_on(self):
        unit = {"enabled": True, "active": True}

        def systemctl(verb, *_flags):
            if verb == "disable":
                unit.update(enabled=False, active=False)
            on = unit["active" if verb == "is-active" else "enabled"]
            return types.SimpleNamespace(returncode=0 if on or verb == "disable" else 3, stdout="active\n" if on else "inactive\n", stderr="")
        ops = mesh.MeshOperations(types.SimpleNamespace(log=types.SimpleNamespace(event=lambda *_, **__: None)))
        ops._systemctl, ops.apply = systemctl, lambda _tuples: None
        intent = self.base / "mesh-admin/intent.json"
        intent.parent.mkdir()
        intent.write_text('{"enabled": true, "actorUid": 1000}')
        self.service.mesh = ops
        with mock.patch.object(mesh, "INTENT_FILE", intent), mock.patch.object(mesh, "SWITCH_FILE", self.base / "mesh-switch.json"), \
                mock.patch.object(mesh, "JOINED_FILE", self.base / "machine-agent/agent-config.json"):
            self.assertEqual({"ok": True, "failed": []}, self.removed())
            self.assertEqual({"enabled": False, "active": False}, unit)
            ops._systemctl = lambda *_: types.SimpleNamespace(returncode=0, stdout="deactivating\n", stderr="")
            self.assertFalse(ops.is_off(wait=0), "a service that is still stopping is not off")

    def test_only_the_machine_agent_may(self):
        users = {"appmage-agent": 961, "root": 0, "greeter": 953, "appmage-mesh": 962}
        with mock.patch.object(authorization.pwd, "getpwnam", side_effect=lambda name: types.SimpleNamespace(pw_uid=users[name])):
            agent = Root(uid=961, agent=False, admin=False)
            self.assertTrue(json.loads(agent.call("MachineRemoved", self.ops.removed))["ok"])
            self.assertEqual([(ACTION, False)], agent.asked)
            for caller in (administrator(), Root(admin=False, window=True), Root(uid=962, agent=False, admin=False),
                           Root(uid=961, agent=False, admin=False, polkit=False)):
                with self.assertRaises(denied(machine_agent.dbus)):
                    caller.call("MachineRemoved", self.ops.removed)
        rule = POLKIT / "rules.d/31-appmage-machine-lost.rules"
        self.assertEqual("yes", evaluate_rule(rule, ACTION, "appmage-agent"))
        self.assertIsNone(evaluate_rule(rule, ACTION, "meera", ["wheel"]))

    def test_a_mesh_service_that_stays_on_is_a_failure(self):
        log = types.SimpleNamespace(event=lambda *_, **__: None)
        ops = mesh.MeshOperations(types.SimpleNamespace(log=log))
        codes = {"is-enabled": 0, "is-active": 0, "disable": 1}
        ops._systemctl = lambda *args: types.SimpleNamespace(returncode=codes[args[0]], stdout="", stderr="")
        applied = []
        with mock.patch.object(ops, "desired", lambda: (False, "joined")), mock.patch.object(ops, "_publish_switch", lambda _: None), \
                mock.patch.object(ops, "apply", applied.append):
            self.assertFalse(ops.reconcile("removed-by-account")["ok"])
            codes["disable"] = 0
            self.assertTrue(ops.reconcile("removed-by-account")["ok"])
        self.assertEqual([[], []], applied, "nothing comes in over the mesh either way")


if __name__ == "__main__":
    unittest.main()
