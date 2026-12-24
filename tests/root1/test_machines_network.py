"""Root1 MachinesNetworkIsolate (cloud-try-compute-pool.md section 9.4): administrator-gated, typed,
one fixed helper with the request on stdin."""
from __future__ import annotations
import json, pathlib, subprocess, sys, unittest
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus
from appmage_dbus_server import machines_network
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import administrator, denied, refused_callers  # noqa: E402

GOOD = {"network": "appmage-trial", "site": {"notApplicable": True}, "turnPorts": ["3478"]}


class FakeService:
    pass


class Runner:
    def __init__(self, stdout='{"ok":true,"network":"appmage-trial","revision":"ab"}\n', code=0):
        self.stdout, self.code, self.calls = stdout, code, []
    def __call__(self, argv, **kw):
        self.calls.append((argv, kw))
        return subprocess.CompletedProcess(argv, self.code, stdout=self.stdout, stderr="")


class MachinesNetworkTests(unittest.TestCase):
    def test_isolate_is_admin_gated_then_runs_only_the_fixed_helper_with_stdin(self):
        root, runner = administrator(), Runner()
        operations = machines_network.MachinesNetworkOperations(FakeService(), runner)
        out = json.loads(root.call("MachinesNetworkIsolate", operations.isolate, json.dumps(GOOD)))
        self.assertEqual([("org.appmage.machines.network", True)], root.asked)
        argv, kw = runner.calls[0]
        self.assertEqual(machines_network.HELPER, argv)
        self.assertEqual(GOOD, json.loads(kw["input"]))
        self.assertFalse(kw.get("shell"))
        self.assertEqual("ab", out["revision"])

    def test_refused_authorization_runs_nothing(self):
        runner = Runner()
        operations = machines_network.MachinesNetworkOperations(FakeService(), runner)
        for why, root in refused_callers().items():
            if why == "a program that is not the session agent":
                root.polkit = False  # polkit asks for the password; it was not given
            with self.subTest(why):
                with self.assertRaises(denied(dbus)) as caught:
                    root.call("MachinesNetworkIsolate", operations.isolate, json.dumps(GOOD))
                self.assertIn("NotAuthorized", caught.exception.get_dbus_name())
        self.assertEqual([], runner.calls)

    def test_requests_are_typed(self):
        bad = [
            {"network": "appmage-trial"},
            {"network": "Bad Name", "site": {"notApplicable": True}},
            {**GOOD, "command": "rm -rf /"},
            {**GOOD, "site": {"notApplicable": True, "publicAddresses": ["203.0.113.7"]}},
            {**GOOD, "site": {"publicAddresses": ["not-an-ip"]}},
            {**GOOD, "extraDeny": ["10.0.0.0/33"]},
            {**GOOD, "turnPorts": ["http"]},
            {**GOOD, "dnsUpstreams": ["192.168.1.1"]},
            {**GOOD, "dnsUpstreams": []},
        ]
        for request in bad:
            runner = Runner()
            with self.assertRaises(dbus.exceptions.DBusException, msg=request):
                machines_network.MachinesNetworkOperations(FakeService(), runner).isolate(json.dumps(request), ":1.9")
            self.assertEqual([], runner.calls)
        machines_network.validate_request(json.dumps({**GOOD, "site": {"publicAddresses": ["203.0.113.7"]}, "dnsUpstreams": ["9.9.9.9"]}))

    def test_helper_failure_is_reported_not_swallowed(self):
        runner = Runner('{"ok":false,"code":"NETWORK_INVALID","error":"lan0 exists but is not a managed bridge."}\n', code=1)
        with self.assertRaisesRegex(dbus.exceptions.DBusException, "not a managed bridge"):
            machines_network.MachinesNetworkOperations(FakeService(), runner).isolate(json.dumps(GOOD), ":1.9")


class PolicyFilesTests(unittest.TestCase):
    def test_polkit_action_exists_and_needs_an_administrator(self):
        text = (ROOT / "mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy").read_text()
        block = text.split('<action id="org.appmage.machines.network">', 1)[1].split("</action>", 1)[0]
        self.assertIn("<allow_any>no</allow_any>", block)
        self.assertIn("<allow_active>auth_admin_keep</allow_active>", block)
        rules = (ROOT / "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules").read_text()
        self.assertIn('"org.appmage.machines.network"', rules)

    def test_root1_exposes_the_method(self):
        server = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        self.assertIn("def MachinesNetworkIsolate(self, payload_json, sender=None): return self.machines_network.isolate(payload_json, sender)", server)


if __name__ == "__main__":
    unittest.main()
