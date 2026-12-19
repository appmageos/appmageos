"""Root1 MachinesNetworkIsolate (cloud-try-compute-pool.md section 9.4): administrator-gated, typed,
one fixed helper with the request on stdin."""
from __future__ import annotations
import json, pathlib, subprocess, sys, unittest
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus
from appmage_dbus_server import machines_network

GOOD = {"network": "appmage-trial", "site": {"notApplicable": True}, "turnPorts": ["3478"]}


class FakeService:
    def __init__(self, deny=False):
        self.deny, self.calls = deny, []
    def authorize_admin(self, sender, action):
        self.calls.append((sender, action))
        if self.deny:
            raise dbus.exceptions.DBusException("no", name="org.appmage.Root1.Error.NotAuthorized")


class Runner:
    def __init__(self, stdout='{"ok":true,"network":"appmage-trial","revision":"ab"}\n', code=0):
        self.stdout, self.code, self.calls = stdout, code, []
    def __call__(self, argv, **kw):
        self.calls.append((argv, kw))
        return subprocess.CompletedProcess(argv, self.code, stdout=self.stdout, stderr="")


class MachinesNetworkTests(unittest.TestCase):
    def test_isolate_is_admin_gated_then_runs_only_the_fixed_helper_with_stdin(self):
        service, runner = FakeService(), Runner()
        out = json.loads(machines_network.MachinesNetworkOperations(service, runner).isolate(json.dumps(GOOD), ":1.9"))
        self.assertEqual([(":1.9", "org.appmage.machines.network")], service.calls)
        argv, kw = runner.calls[0]
        self.assertEqual(machines_network.HELPER, argv)
        self.assertEqual(GOOD, json.loads(kw["input"]))
        self.assertFalse(kw.get("shell"))
        self.assertEqual("ab", out["revision"])

    def test_refused_authorization_runs_nothing(self):
        runner = Runner()
        with self.assertRaises(dbus.exceptions.DBusException):
            machines_network.MachinesNetworkOperations(FakeService(deny=True), runner).isolate(json.dumps(GOOD), ":1.9")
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


def facade_methods(*names):
    """Root1's own authorize/authorize_admin, compiled from the facade and bound to a fake service."""
    import ast, types
    facade = ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"
    tree = ast.parse(facade.read_text())
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "RootService")
    module = ast.Module(body=[n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name in names], type_ignores=[])
    namespace = {"dbus": dbus}
    exec(compile(module, str(facade), "exec"), namespace)
    return {name: namespace[name] for name in names}


class RealPolkitRefusal:
    """Root1's real authorize_admin and authorize; only polkit's answer is faked: refused."""
    def __init__(self, agent, window=True):
        import types
        self.agent, self.window, self.checked = agent, window, []
        for name, fn in facade_methods("authorize", "authorize_admin", "is_session_agent").items():
            setattr(self, name, types.MethodType(fn, self))
        outer = self
        class Authority:
            def CheckAuthorization(self, subject, action, details, flags, cancel, timeout=None):
                outer.checked.append((action, dict(details)))
                return (False, False, {})
        self.authority = Authority()
    def require_session_agent(self, _sender): pass
    def session_agent_identity_error(self, _sender): return None if self.agent else "not the session agent"
    def session_elevation_active(self, _uid): return self.window
    def sender_uid(self, _sender): return 1000


class AdminRefusalTests(unittest.TestCase):
    def test_polkit_refusing_auth_admin_refuses_isolate_and_runs_nothing(self):
        for agent in (True, False):
            service, runner = RealPolkitRefusal(agent=agent), Runner()
            with self.assertRaises(dbus.exceptions.DBusException) as caught:
                machines_network.MachinesNetworkOperations(service, runner).isolate(json.dumps(GOOD), ":1.9")
            self.assertIn("NotAuthorized", str(getattr(caught.exception, "_dbus_error_name", "") or caught.exception.get_dbus_name()))
            self.assertEqual("org.appmage.machines.network", service.checked[0][0])
            self.assertEqual([], runner.calls, "nothing runs after a refusal")

    def test_the_session_agent_without_an_administrator_window_is_refused_even_if_polkit_says_yes(self):
        service, runner = RealPolkitRefusal(agent=True, window=False), Runner()
        service.authority.CheckAuthorization = lambda *a, **k: (True, False, {})
        with self.assertRaises(dbus.exceptions.DBusException):
            machines_network.MachinesNetworkOperations(service, runner).isolate(json.dumps(GOOD), ":1.9")
        self.assertEqual([], runner.calls)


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
