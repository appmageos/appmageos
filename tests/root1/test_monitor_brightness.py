"""An external monitor's brightness: who may ask, which bus is used and what is sent on it."""
from __future__ import annotations
import json, pathlib, sys, tempfile, unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve(); sys.path[:0] = [str(HERE.parents[2] / "mkosi.extra/usr/lib/appmage"), str(HERE.parent)]
import dbus_isolation
from appmage_dbus_server import authorization, monitor_brightness as brightness

PATCHES = []
def setUpModule(): dbus_isolation.isolate(PATCHES)
def tearDownModule(): dbus_isolation.restore(PATCHES)


class Monitor:
    """A monitor on the wire: answers brightness questions and takes new values."""
    def __init__(self, now=50, most=100, deaf=0, broken=None):
        self.now, self.most, self.deaf, self.broken, self.sent, self.buses, self.pending = now, most, deaf, broken, [], [], None
    def open(self, bus): self.buses.append(bus); return self
    def __enter__(self): return self
    def __exit__(self, *_error): pass
    def write(self, data):
        self.sent.append(data)
        check = 0x6E
        for byte in data[:-1]: check ^= byte
        assert check == data[-1], "a monitor drops a message with a wrong checksum"
        if data[2] == 0x03: self.now = data[4] << 8 | data[5]
        self.pending = data[2] == 0x01
    def read(self, size):
        assert self.pending and size == 11
        if self.deaf: self.deaf -= 1; return b"\x6e\x80" + bytes(9)
        body = [0x6E, 0x88, 0x02, 0x00, 0x10, 0x00, self.most >> 8, self.most & 255, self.now >> 8, self.now & 255]
        check = 0x50
        for byte in body: check ^= byte
        if self.broken: check ^= 1
        return bytes([*body, check])


class Service:
    def __init__(self, here=True):
        self.log = mock.Mock()
        self.sign_in_scale = mock.Mock(at_this_computer=lambda uid: here and uid == 1000)
    def sender_uid(self, _sender): return 1000


class Brightness(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.drm = pathlib.Path(folder.name)
        for name, status, bus in (("card1-HDMI-A-1", "connected", "i2c-7"), ("card1-eDP-1", "connected", "i2c-3"),
                                  ("card1-DP-1", "disconnected", "i2c-4"), ("card1-DP-2", "connected", None)):
            (self.drm / name).mkdir(); (self.drm / name / "status").write_text(status + "\n")
            if bus: (self.drm / name / bus).mkdir()
        self.time, self.slept = 0.0, []

    def sleep(self, seconds): self.slept.append(seconds); self.time += seconds

    def ask(self, request, monitor=None, service=None):
        self.monitor, self.service = monitor or Monitor(), service or Service()
        ops = getattr(self, "ops", None) or brightness.MonitorBrightnessOperations(self.service, self.monitor.open, self.drm, self.sleep, lambda: self.time)
        try:
            return json.loads(ops.run(request if isinstance(request, str) else json.dumps(request), ":1.5"))
        except brightness.dbus.exceptions.DBusException as refused:
            return refused.get_dbus_name().rsplit(".", 1)[1]

    def test_it_is_read_and_set_in_the_monitors_own_steps(self):
        self.assertEqual(self.ask({"output": "HDMI-A-1"}, Monitor(now=20, most=80)), {"ok": True, "supported": True, "percent": 25})
        self.assertEqual(self.monitor.sent, [bytes([0x51, 0x82, 0x01, 0x10, 0xAC])], "only the question")
        self.assertEqual(self.ask({"output": "HDMI-A-1", "percent": 50}, Monitor(now=20, most=80))["percent"], 50)
        self.assertEqual((self.monitor.now, self.monitor.buses), (40, [7]))
        self.assertEqual({data[2:4] for data in self.monitor.sent}, {b"\x01\x10", b"\x03\x10"}, "no other command or code")

    def test_the_same_value_is_not_written_again_and_writes_keep_their_distance(self):
        monitor = Monitor()
        self.ops = brightness.MonitorBrightnessOperations(Service(), monitor.open, self.drm, self.sleep, lambda: self.time)
        for percent in (50, 60, 60, 70): self.ask({"output": "HDMI-A-1", "percent": percent}, monitor)
        self.assertEqual([data[5] for data in monitor.sent if data[2] == 3], [60, 70])
        written = []
        monitor.write = (lambda write: lambda data: (data[2] == 3 and written.append(self.time), write(data)))(monitor.write)
        for percent in (10, 20, 30): self.ask({"output": "HDMI-A-1", "percent": percent}, monitor)
        self.assertTrue(all(b - a >= brightness.MIN_WRITE_GAP_S - 1e-9 for a, b in zip(written, written[1:])), written)

    def test_a_monitor_that_misses_a_question_is_asked_again_and_a_silent_one_has_no_slider(self):
        self.assertEqual(self.ask({"output": "HDMI-A-1"}, Monitor(deaf=2))["percent"], 50)
        for monitor in (Monitor(deaf=99), Monitor(broken=True), Monitor(most=0)):
            self.assertEqual(self.ask({"output": "HDMI-A-1", "percent": 5}, monitor), {"ok": True, "supported": False})
            self.assertFalse([data for data in monitor.sent if data[2] == 3], "nothing is written to a monitor that does not answer")
        gone = mock.Mock(open=mock.Mock(side_effect=OSError))
        self.assertEqual(self.ask({"output": "HDMI-A-1"}, gone), {"ok": True, "supported": False})

    def test_only_a_connected_external_monitor_has_a_bus(self):
        for name in ("eDP-1", "DP-1", "DP-2", "DP-9"):
            self.assertEqual(self.ask({"output": name}), {"ok": True, "supported": False}, name)
            self.assertEqual(self.monitor.buses, [], name)

    def test_everyone_else_and_every_other_request_is_refused(self):
        good = {"output": "HDMI-A-1", "percent": 5}
        rule = authorization.TABLE["MonitorBrightness"]
        self.assertEqual(rule.action, "org.appmage.display.brightness")
        self.assertIn("MonitorBrightness", authorization.LANES)
        self.assertEqual(self.ask(good, service=Service(here=False)), "NotAuthorized")
        for bad in ("", "[]", "null", "{}", "x" * 300, {**good, "bus": 1}, {**good, "percent": 101}, {**good, "percent": -1}, {**good, "percent": True},
                    {**good, "percent": 5.0}, {**good, "percent": None}, {"output": "../HDMI-A-1"}, {"output": "HDMI-A-1\n"}, {"output": 7}):
            self.assertEqual(self.ask(bad), "InvalidArgument", bad)
            self.assertEqual(self.monitor.buses, [])


if __name__ == "__main__":
    unittest.main()
