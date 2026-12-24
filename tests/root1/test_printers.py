"""Changing a printer changes it for every account: only an administrator with an open approval, only the named
actions, and only fixed programs. Looking which printers are there needs nothing."""
from __future__ import annotations
import json, pathlib, subprocess, sys, unittest
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import dbus
from appmage_dbus_server import printers
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from root1_call import Root, administrator, denied, refused_callers  # noqa: E402

ADD = {"action": "add", "name": "Office", "uri": "ipp://printer.local/ipp/print"}


def operations(returncode=0, stdout=""):
    run = mock.Mock(return_value=subprocess.CompletedProcess([], returncode, stdout=stdout, stderr="lpadmin: No"))
    service = mock.Mock()
    service.sender_uid.return_value = 1000
    return printers.PrinterOperations(service, run), run


class PrinterTests(unittest.TestCase):
    def test_each_action_runs_its_own_program(self):
        for request, command in (
            (ADD, ["/usr/bin/lpadmin", "-p", "Office", "-E", "-v", "ipp://printer.local/ipp/print", "-m", "everywhere"]),
            ({"action": "remove", "name": "Office"}, ["/usr/bin/lpadmin", "-x", "Office"]),
            ({"action": "pause", "name": "Büro"}, ["/usr/bin/cupsdisable", "Büro"]),
            ({"action": "resume", "name": "Office"}, ["/usr/bin/cupsenable", "Office"]),
            ({"action": "cancel-job", "job": "Office-4"}, ["/usr/bin/cancel", "Office-4"]),
            ({"action": "restart-job", "job": "Office-4"}, ["/usr/bin/lp", "-i", "Office-4", "-H", "restart"]),
        ):
            with self.subTest(request["action"]):
                root, (does, run) = administrator(), operations()
                self.assertEqual({"ok": True}, json.loads(root.call("PrinterManage", does.manage, json.dumps(request))))
                self.assertEqual([("org.appmage.printers.manage", True)], root.asked)
                self.assertEqual(command, run.call_args.args[0])

    def test_nobody_else_changes_a_printer(self):
        does, run = operations()
        for why, root in refused_callers().items():
            with self.subTest(why), self.assertRaises(denied(dbus)):
                root.call("PrinterManage", does.manage, json.dumps(ADD))
        run.assert_not_called()

    def test_anything_else_is_no_request(self):
        does, run = operations()
        for bad in ("", "[]", "{}", '"add"', json.dumps({"action": "default", "name": "Office"}),
                    *(json.dumps({**ADD, **change}) for change in (
                        {"name": "-x"}, {"name": "a b"}, {"name": ["Office"]}, {"extra": "1"}, {"uri": "cups-pdf:/"},
                        {"uri": "file:///dev/sda"}, {"uri": "ipp://a b"}, {"uri": "ipp://a\n"}, {"uri": "ipp://" + "a" * 2000})),
                    json.dumps({"action": "remove", "name": "-a"}), json.dumps({"action": "cancel-job", "job": "-a"}),
                    json.dumps({"action": "cancel-job", "job": "Office"}), "[" * 100_000):
            with self.subTest(bad[:80]), self.assertRaisesRegex(dbus.exceptions.DBusException, "not a request about a printer"):
                does.manage(bad, ":1.5")
        run.assert_not_called()

    def test_a_refusal_of_the_printing_system_is_an_error(self):
        does, _ = operations(returncode=1)
        with self.assertRaisesRegex(dbus.exceptions.DBusException, "refused"):
            does.manage(json.dumps(ADD), ":1.5")
        does, run = operations()
        run.side_effect = subprocess.TimeoutExpired("lpadmin", 60)
        with self.assertRaisesRegex(dbus.exceptions.DBusException, "did not answer"):
            does.manage(json.dumps(ADD), ":1.5")

    def test_a_standard_account_sees_the_printers_nearby(self):
        does, run = operations(stdout="network ipp\ndirect usb://Brand/Model?serial=1\nnetwork dnssd://Office._ipp._tcp.local/\nfile cups-brf:/\nnetwork beh:/x\n")
        found = json.loads(Root(admin=False).call("PrinterDiscover", does.discover))
        self.assertEqual([{"type": "direct", "uri": "usb://Brand/Model?serial=1"}, {"type": "network", "uri": "dnssd://Office._ipp._tcp.local/"}], found)
        self.assertEqual(["/usr/bin/lpinfo", "-v"], run.call_args.args[0])


class CupsSettings(unittest.TestCase):
    def test_only_root_changes_printers_without_a_question(self):
        """The image's own step, run on the file Arch ships and on one without the line."""
        import re, tempfile
        step = re.search(r"^if \[ -f /etc/cups/cups-files\.conf \]; then\n.*?^fi$", (ROOT / "mkosi.postinst").read_text(), re.M | re.S).group(0)
        for before in ("#User 209\nSystemGroup sys root wheel\nLogFileGroup 0\n", "SystemGroup wheel\n  SystemGroup lpadmin\n", "# nothing\n"):
            with tempfile.NamedTemporaryFile("w+") as conf:
                conf.write(before); conf.flush()
                subprocess.run(["bash", "-c", step.replace("/etc/cups/cups-files.conf", conf.name)], check=True)
                groups = re.findall(r"^\s*SystemGroup\s+(.*)$", pathlib.Path(conf.name).read_text(), re.M)
            self.assertEqual(["root"], groups, before)


if __name__ == "__main__":
    unittest.main()
