"""polkit's answer decides only in its real shape, and a request always ends (authorization.py, mesh.py)."""
import ast
import pathlib
import sys
import unittest
import xml.etree.ElementTree as ElementTree
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "mkosi.extra/usr/lib/appmage")]
import dbus_isolation  # noqa: E402
import real_dbus  # noqa: E402
from appmage_dbus_server import authorization, mesh, polkit  # noqa: E402
from root1_call import Root, administrator  # noqa: E402

dbus = dbus_isolation.fake_dbus_module()  # real types; the errors as every other test here sees them
PATCHES = []
PER_REQUEST = {
    "account_identity_upgrade.py:homed_uuid", "owner_identity.py:_ask", "platform.py:_metered", "platform.py:_homes",
    "sign_in_scale.py:_properties", "sign_in_scale.py:at_this_computer", "users.py:home1_manager", "sync.py:home_manager",
    "removable_media.py:read", "appmage-installerd.py:take_install_inhibitor"}
LIB = HERE.parents[1] / "mkosi.extra/usr/lib/appmage"
AUTHORITY = "org.freedesktop.PolicyKit1.Authority"


def setUpModule():
    dbus_isolation.isolate(PATCHES, dbus)


def tearDownModule():
    dbus_isolation.restore(PATCHES)


class AnswerTests(unittest.TestCase):
    def ask(self, root, method=lambda root, sender=None: "done", name="CheckForUpdate"):
        """One request as dbus-python hands it over. Returns what the caller was told, once."""
        told = []
        method._dbus_out_signature, method._dbus_async_callbacks = "s", None
        with mock.patch.dict(authorization.LANES, clear=True):
            root.answer_method(name, method, (), {"sender": ":1.5"}, lambda *values: told.append(values),
                               lambda problem: told.append(problem.get_dbus_name()))
        self.assertEqual(1, len(told), told)
        return told[0]

    def setUp(self):
        rule = authorization.administrator("org.appmage.system.update", "settings.system", others=authorization.POLKIT)
        patch = mock.patch.dict(authorization.TABLE, CheckForUpdate=rule)
        patch.start()
        self.addCleanup(patch.stop)

    def test_yes_no_and_nothing(self):
        self.assertEqual(("done",), self.ask(administrator()))
        self.assertIn("NotAuthorized", self.ask(administrator(polkit=False)))
        root = administrator()
        root.authority = real_dbus.StandIn(AUTHORITY, CheckAuthorization=mock.Mock(side_effect=dbus.exceptions.DBusException("gone")))
        with self.assertLogs(authorization.LOG, "ERROR"):
            self.assertIn("NotAuthorized", self.ask(root))

    def test_an_answer_of_another_shape_is_a_no(self):
        for values in ((), (True,), (True, False, {}), ("yes",), ((True,),), ((1, False, {}),), ((None, True, {}),), ([True, False, {}],)):
            root = administrator()
            root.authority = mock.Mock()
            root.authority.CheckAuthorization = lambda *_request, reply_handler, **_more: reply_handler(*values)
            with self.assertLogs(polkit.LOG, "ERROR"):
                self.assertIn("NotAuthorized", self.ask(root), values)
            root.authority.CheckAuthorization = lambda *_request, **_more: values[0] if values else None
            with self.assertLogs(polkit.LOG, "ERROR"), self.assertRaisesRegex(Exception, "."):
                root.require(":1.5", authorization.TABLE["CheckForUpdate"])

    def test_the_stand_in_refuses_another_shape(self):
        for wrong in ((True, False), (True, False, {}, 1), "yes", [True, False, {}]):
            with self.assertRaises((TypeError, ValueError)):
                real_dbus.StandIn(AUTHORITY, CheckAuthorization=lambda *_: wrong).CheckAuthorization(
                    ("system-bus-name", {"name": dbus.String(":1.5", variant_level=1)}), "a", {}, dbus.UInt32(0), "")
        with self.assertRaises(AssertionError):
            real_dbus.StandIn(AUTHORITY, CheckAuthorisation=lambda *_: None)

    def test_no_other_stand_in_invents_an_answer(self):
        """A test that plays one of these services takes the answer's shape from real_dbus."""
        methods = {method.get("name") for method in real_dbus.DESCRIPTION.iter("method")}
        for path in HERE.glob("*.py"):
            source = path.read_text()
            played = sorted(name for name in methods if f"def {name}(" in source or f"{name}=mock" in source)
            self.assertTrue(not played or "real_dbus" in source, f"{path.name}: {played}")

    def test_a_service_that_is_kept_is_asked_by_its_name(self):
        """Without follow_name_owner_changes a proxy keeps the address the service had, and fails for good once
        the service restarts. PER_REQUEST names the functions that look the service up for each request."""
        found = set()
        for path in (LIB / "appmage-dbus-server.py", LIB / "appmage-installerd.py", *LIB.glob("appmage_*_server/*.py")):
            tree = ast.parse(path.read_text())
            functions = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)]
            for call in ast.walk(tree):
                if (isinstance(call, ast.Call) and getattr(call.func, "attr", "") == "get_object"
                        and "org.freedesktop.DBus" not in [getattr(a, "value", None) for a in call.args]
                        and "follow_name_owner_changes" not in [k.arg for k in call.keywords]):
                    inside = [f.name for f in functions if f.lineno <= call.lineno <= f.end_lineno]
                    found.add(f"{path.name}:{inside[-1] if inside else 'module'}")
        self.assertEqual(PER_REQUEST, found)

    def test_the_description_is_the_installed_one(self):
        def types(root, interface, method):
            found = root.find(f"interface[@name='{interface}']/method[@name='{method}']")
            return [(arg.get("direction", "in"), arg.get("type")) for arg in found.findall("arg")]
        compared = 0
        for interface in real_dbus.DESCRIPTION.findall("interface"):
            installed = pathlib.Path("/usr/share/dbus-1/interfaces") / f"{interface.get('name')}.xml"
            if installed.exists():
                root = ElementTree.parse(installed).getroot()
                for method in interface.findall("method"):
                    compared += 1
                    names = (interface.get("name"), method.get("name"))
                    self.assertEqual(types(root, *names), types(real_dbus.DESCRIPTION, *names), names)
        if not compared:
            self.skipTest("no interface descriptions are installed here")

    def test_work_beside_the_main_loop_always_ends(self):
        told, posted = [], []

        def broken(_value):
            raise RuntimeError("not sent")
        with self.assertLogs(mesh.LOG, "ERROR"):
            thread = mock.Mock(side_effect=lambda target, **_: mock.Mock(start=target))
            with mock.patch.object(mesh.threading, "Thread", thread):
                mesh.MeshOperations.run_detached(lambda: 1, broken, told.append, post=posted.append)
            posted[0]()
        self.assertEqual(1, len(told))


if __name__ == "__main__":
    unittest.main()
