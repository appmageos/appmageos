"""The sign-in screen's display scale (project/docs/architecture/specs/sign-in-screen-scale.md)."""
from __future__ import annotations
import json, os, pathlib, re, stat, subprocess, sys, tempfile, unittest
from unittest import mock
ROOT = pathlib.Path(__file__).resolve().parents[2]; APPMAGE = ROOT / "mkosi.extra/usr/lib/appmage"; sys.path.insert(0, str(APPMAGE))
import appmage_sign_in_scale as scale
from appmage_dbus_server import sign_in_scale as operations
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import dbus_isolation
from real_dbus import answer  # noqa: E402
from root1_call import Root  # noqa: E402

PATCHES = []
BASE = ROOT / "mkosi.extra/etc/greetd/wayfire-login.ini"


def setUpModule():
    fake = dbus_isolation.fake_dbus_module()
    fake.Interface = lambda target, interface: target.interface(interface)
    dbus_isolation.isolate(PATCHES, fake)


def tearDownModule(): dbus_isolation.restore(PATCHES)


def edid(serial=1, text=b""):
    block = bytearray(128)
    block[:8] = scale.EDID_HEADER
    block[8:18] = b"\x10\xac\x01\x02" + serial.to_bytes(4, "little") + b"\x01\x20"
    if text:
        block[54:72] = b"\x00\x00\x00\xff\x00" + text.ljust(13, b" ")
    return bytes(block)


class Machine(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.drm, self.state = self.root / "drm", self.root / "config/sign-in-scale.json"
        self.drm.mkdir()

    def screen(self, connector="eDP-1", data=None, mode="1920x1080", status="connected", card=1):
        path = self.drm / f"card{card}-{connector}"
        path.mkdir(exist_ok=True)
        (path / "status").write_text(status + "\n")
        (path / "edid").write_bytes(edid() if data is None else data)
        (path / "modes").write_text(f"{mode}\n640x480\n" if mode else "")

    def keep(self, **scales): return scale.remember({k.replace("_", "-"): v for k, v in scales.items()}, self.state, self.drm)
    def greeter(self, wait=0): return scale.greeter_scales(self.state, self.drm, wait)

    def test_the_greeter_runs_the_file_by_itself(self):
        """start-login-shell starts it with -I: no other module of ours can be imported then."""
        run = subprocess.run([sys.executable, "-I", str(APPMAGE / "appmage_sign_in_scale.py"), "--greeter-config",
                              str(self.root / "out.ini"), "--base", str(BASE)], capture_output=True, text=True, timeout=30)
        self.assertEqual((0, ""), (run.returncode, run.stderr))


class RememberedScale(Machine):
    def test_the_kept_scale_is_used_for_that_screen(self):
        self.screen()
        self.assertEqual(self.keep(eDP_1=1.5), ["eDP-1"])
        self.assertEqual(self.greeter(), {"eDP-1": 1.5})

    def test_it_follows_the_screen_to_another_connector(self):
        self.screen("HDMI-A-1", edid(7)); self.keep(HDMI_A_1=1.5)
        self.screen("HDMI-A-1", status="disconnected"); self.screen("DP-2", edid(7))
        self.assertEqual(self.greeter(), {"DP-2": 1.5})

    def test_an_unknown_screen_keeps_the_default(self):
        self.screen("HDMI-A-1", edid(7)); self.keep(HDMI_A_1=1.5)
        self.screen("HDMI-A-1", edid(8))
        self.assertEqual(self.greeter(), {})
        self.screen("HDMI-A-1", edid(7, b"SERIAL-2"))
        self.assertEqual(self.greeter(), {}, "same numbers, another serial text")

    def test_the_last_one_kept_wins_and_100_percent_is_the_default(self):
        self.screen()
        self.keep(eDP_1=1.5); self.keep(eDP_1=1.25)
        self.assertEqual(self.greeter(), {"eDP-1": 1.25})
        self.keep(eDP_1=1)
        self.assertEqual(self.greeter(), {})

    def test_a_scale_that_does_not_fit_becomes_the_largest_step_that_does(self):
        self.assertEqual((scale.MIN_LOGICAL_WIDTH, scale.MIN_LOGICAL_HEIGHT), (800, 505), "the measured sign-in page (TASK-925)")
        self.screen()
        for kept in (1.75, 2):
            self.keep(eDP_1=kept)
            self.assertEqual(self.greeter(), {"eDP-1": kept}, f"1920x1080 kept at {kept}: the page fits")
        self.keep(eDP_1=1.25)
        self.assertEqual(self.greeter(), {"eDP-1": 1.25}, "never larger than what was kept")
        self.keep(eDP_1=2)
        self.screen(mode="2560x1440")
        self.assertEqual(self.greeter(), {"eDP-1": 2.0}, "more pixels: the kept scale itself")
        for small, step in (("1366x768", 1.5), ("1280x720", 1.25)):
            self.screen(mode=small)
            self.assertEqual(self.greeter(), {"eDP-1": step}, f"{small} kept at 2: the largest step that fits")
        self.screen(mode="1024x600")
        self.assertEqual(self.greeter(), {}, "1024x600: nothing larger fits")
        self.screen(mode="")
        self.assertEqual(self.greeter(), {}, "size unknown")

    def test_a_screen_without_edid_goes_by_its_connector(self):
        self.screen("Virtual-1", b""); self.keep(Virtual_1=1.5)
        self.assertEqual(self.greeter(), {"Virtual-1": 1.5})

    def test_the_file_is_readable_by_the_greeter_holds_no_serial_and_stays_small(self):
        self.screen(data=edid(5, b"SN-SECRET-99"))
        self.keep(eDP_1=1.5)
        self.assertEqual(stat.S_IMODE(self.state.stat().st_mode), 0o644)
        self.assertNotIn("SN-SECRET", self.state.read_text())
        for serial in range(100, 100 + scale.MAX_SCREENS + 4):
            self.screen(data=edid(serial)); self.keep(eDP_1=1.25)
        record = json.loads(self.state.read_text())
        self.assertEqual(len(record["screens"]), scale.MAX_SCREENS)
        self.assertEqual(self.greeter(), {"eDP-1": 1.25}, "the newest stays")
        self.assertEqual([p.name for p in self.state.parent.iterdir()], [self.state.name], "no temporary file left")

    def test_a_failed_write_keeps_the_old_file(self):
        self.screen(); self.keep(eDP_1=1.5)
        with mock.patch.object(scale.os, "replace", side_effect=OSError("full")), self.assertRaises(OSError):
            self.keep(eDP_1=1.25)
        self.assertEqual(self.greeter(), {"eDP-1": 1.5})
        self.assertEqual(len(list(self.state.parent.iterdir())), 1)

    def test_broken_files_mean_the_default(self):
        self.screen(); self.keep(eDP_1=1.5)
        good = json.loads(self.state.read_text())["screens"][0]
        broken = [b"", b"{", b"\xff\xfe\x00", b"null", b"[]", b"7", b'{"schemaVersion":1}', b"[" * 5000,
                  json.dumps({"schemaVersion": 2, "screens": [good]}).encode(),
                  json.dumps({"schemaVersion": 1, "screens": {"id": good["id"]}}).encode(),
                  json.dumps({"schemaVersion": 1, "screens": [good], "pad": "x" * 20000}).encode()]
        for value in (0, -1, 1.3, 99, "1.5", None, True, [1.5], float("nan"), float("inf")):
            broken.append(json.dumps({"schemaVersion": 1, "screens": [{"id": good["id"], "scale": value}]}).encode())
        for raw in broken:
            self.state.write_bytes(raw)
            self.assertEqual(self.greeter(), {}, raw[:60])
        self.state.write_text(json.dumps({"schemaVersion": 1, "screens": [None, {"id": "../x", "scale": 1.5}, good]}))
        self.assertEqual(self.greeter(), {"eDP-1": 1.5}, "one bad entry does not lose the others")
        self.state.unlink(); self.state.mkdir()
        self.assertEqual(self.greeter(), {})

    def test_it_waits_briefly_for_a_screen_only_when_there_is_something_to_apply(self):
        with mock.patch.object(scale.time, "sleep") as sleep:
            self.assertEqual(self.greeter(wait=5), {})
            sleep.assert_not_called()
            self.screen(); self.keep(eDP_1=1.5); self.screen(status="disconnected")
            sleep.side_effect = lambda _s: self.screen()
            self.assertEqual(self.greeter(wait=5), {"eDP-1": 1.5})
            self.assertEqual(sleep.call_count, 1)

    def test_settings_offers_exactly_these_steps(self):
        web = ROOT / "subsystems/web-runtime/apps"
        panel = (web / "settings/src/client/components/panels/DisplayPanel.js").read_text()
        offered = re.findall(r'<option value="([\d.]+)" \$\{selectedMon\.scale', panel)
        self.assertEqual(tuple(float(v) for v in offered), scale.STEPS)
        helper = (web / "system-ui-server/src/server/helpers/sign-in-scale.js").read_text()
        listed = re.search(r"SIGN_IN_SCALES = Object\.freeze\(\[([^\]]+)\]", helper)[1]
        self.assertEqual(tuple(float(v) for v in listed.split(",")), scale.STEPS)


class StartLoginShell(Machine):
    """The real end of start-login-shell, with this machine's folders and a compositor that only says how it was started."""

    def start(self, helper=None, keyboard_helper=None, vconsole=None):
        source = (APPMAGE / "start-login-shell").read_text()
        tail = source[source.index("greeter_config="):]
        module = self.root / "helper.py"
        text = (APPMAGE / "appmage_sign_in_scale.py").read_text()
        for old, new in {"/var/lib/appmage/config/sign-in-scale.json": self.state, "/sys/class/drm": self.drm, "/etc/greetd/wayfire-login.ini": BASE}.items():
            self.assertIn(f'"{old}"', text); text = text.replace(f'"{old}"', f'"{new}"')
        module.write_text(helper if helper is not None else text)
        # The system keyboard (appmage_keyboard.py) from this machine's own vconsole.conf.
        keyboard = self.root / "keyboard.py"
        keyboard_text = (APPMAGE / "appmage_keyboard.py").read_text()
        for old, new in {"/etc/vconsole.conf": self.root / "vconsole.conf", "/etc/X11/xorg.conf.d/00-keyboard.conf": self.root / "00-keyboard.conf"}.items():
            self.assertIn(f'"{old}"', keyboard_text); keyboard_text = keyboard_text.replace(f'"{old}"', f'"{new}"')
        keyboard.write_text(keyboard_helper if keyboard_helper is not None else keyboard_text)
        if vconsole is not None:
            (self.root / "vconsole.conf").write_text(vconsole)
        # The shipped configuration stays /etc/greetd/wayfire-login.ini for the compositor; helpers read the repo's copy.
        tail = tail.replace('greeter_config=/etc/greetd/wayfire-login.ini', f'greeter_config=/etc/greetd/wayfire-login.ini; shipped={BASE}', 1)
        tail = tail.replace('--greeter-config "$greeter_config"', '--greeter-config "$shipped"')
        tail = tail.replace('--base "$greeter_config"', '--base "${keyboard_config:-$shipped}"')
        tail = tail.replace("/usr/lib/appmage/appmage_sign_in_scale.py", str(module)).replace("/usr/lib/appmage/appmage_keyboard.py", str(keyboard)).replace("timeout -k 1 4", "timeout -k 1 2")
        tools = self.root / "bin"; tools.mkdir(exist_ok=True)
        (tools / "wayfire").write_text('#!/bin/sh\necho "STARTED $2"\ncase "$2" in /etc/*) ;; *) cat "$2";; esac\n'); (tools / "wayfire").chmod(0o755)
        done = subprocess.run(["bash", "-c", "set -euo pipefail\n" + tail], capture_output=True, text=True, timeout=20,
                              env={"PATH": f"{tools}:{os.environ['PATH']}", "XDG_CONFIG_HOME": str(self.root / "run")})
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    DEFAULT = "STARTED /etc/greetd/wayfire-login.ini\n"

    def test_a_kept_scale_reaches_the_compositor_with_the_rest_unchanged(self):
        self.screen(); self.keep(eDP_1=1.5)
        out = self.start()
        self.assertIn("[output:eDP-1]\nscale = 1.500000\n", out)
        self.assertIn(BASE.read_text().strip(), out)
        self.assertNotIn("mode", out.split("[output:eDP-1]")[1], "a mode line made the compositor spin")

    def test_nothing_saved_unknown_or_broken_starts_the_normal_screen(self):
        self.screen()
        self.assertEqual(self.start(), self.DEFAULT)
        self.keep(eDP_1=1.5); self.screen(data=edid(9))
        self.assertEqual(self.start(), self.DEFAULT)
        self.screen(); self.state.write_text('{"schemaVersion":1,"screens":[{"id"')
        self.assertEqual(self.start(), self.DEFAULT)

    def test_a_helper_that_fails_or_hangs_never_stops_the_sign_in_screen(self):
        for helper in ("raise SystemExit(3)", "syntax error here", "import time; time.sleep(60)", "print('/nowhere/at.all')"):
            self.assertEqual(self.start(helper), self.DEFAULT, helper)

    def test_the_system_keyboard_reaches_the_login_screen(self):
        """TASK-897: the layout chosen at install, not a fixed us."""
        self.screen()
        out = self.start(vconsole='KEYMAP=de-latin1-nodeadkeys\nXKBLAYOUT=de\nXKBVARIANT=nodeadkeys\n')
        self.assertTrue(out.startswith("STARTED " + str(self.root / "run/wayfire-login-keyboard.ini")), out)
        self.assertIn("[input]\nxkb_layout = de\nxkb_variant = nodeadkeys\n", out)
        self.assertNotIn("xkb_layout = us", out)
        self.assertIn("appmage_login_shell = /usr/bin/shell --login-mode", out, "the rest of the shipped configuration")

    def test_the_keyboard_and_a_kept_scale_both_apply(self):
        self.screen(); self.keep(eDP_1=1.5)
        out = self.start(vconsole="XKBLAYOUT=gb\n")
        self.assertIn("xkb_layout = gb", out)
        self.assertIn("[output:eDP-1]\nscale = 1.500000\n", out)

    def test_us_or_an_unreadable_keyboard_starts_the_normal_screen(self):
        self.screen()
        self.assertEqual(self.start(vconsole="KEYMAP=us\nXKBLAYOUT=us\n"), self.DEFAULT)
        self.assertEqual(self.start(vconsole="XKBLAYOUT=$(reboot)\n"), self.DEFAULT)
        for helper in ("raise SystemExit(3)", "syntax error here", "import time; time.sleep(60)", "print('/nowhere/at.all')"):
            self.assertEqual(self.start(keyboard_helper=helper), self.DEFAULT, helper)


class Bus:
    """logind with the given sessions: (uid, seat, properties)."""
    def __init__(self, *sessions, broken=False): self.sessions, self.broken = sessions, broken
    def get_object(self, _name, path):
        bus = self
        class Target:
            def interface(self, _interface): return self
            def ListSessions(self, timeout):
                if bus.broken: raise operations.dbus.exceptions.DBusException("no reply")
                return answer("org.freedesktop.login1.Manager", "ListSessions",
                              [(str(i), s[0], "person", s[1], f"/s/{i}") for i, s in enumerate(bus.sessions)])
            def GetAll(self, _interface, timeout):
                return answer("org.freedesktop.DBus.Properties", "GetAll", bus.sessions[int(path.rsplit("/", 1)[1])][2])
        return Target()


HERE = {"Active": True, "Remote": False, "Class": "user", "Type": "wayland"}
REQUEST = json.dumps({"screens": [{"output": "eDP-1", "scale": 1.5}]})


class Service:
    def __init__(self, *sessions, agent=True, broken=False):
        self.bus, self.root, self.log = Bus(*sessions, broken=broken), Root(admin=False, agent=agent), mock.Mock()
    def sender_uid(self, _sender): return 1000


ACTION = "org.appmage.display.sign-in-scale"


class Root1Method(unittest.TestCase):
    def ask(self, service, payload=REQUEST):
        self.saved = []
        ops = operations.SignInScaleOperations(service, remember=lambda scales: self.saved.append(scales) or list(scales))
        return json.loads(service.root.call("SignInScaleSet", ops.set, payload))

    def refused(self, name, service, payload=REQUEST):
        with self.assertRaises(operations.dbus.exceptions.DBusException) as caught: self.ask(service, payload)
        self.assertEqual(caught.exception.get_dbus_name(), f"org.appmage.Root1.Error.{name}")
        self.assertEqual(self.saved, [])

    def test_someone_at_this_computer_saves_through_their_agent(self):
        service = Service((1000, "seat0", HERE))
        self.assertEqual(self.ask(service), {"ok": True, "saved": ["eDP-1"]})
        self.assertEqual(self.saved, [{"eDP-1": 1.5}])
        self.assertEqual(service.root.asked, [("org.appmage.display.sign-in-scale", True)])

    def test_everyone_else_is_refused(self):
        self.refused("NotAuthorized", Service((1000, "seat0", HERE), agent=False))
        self.refused("NotAuthorized", Service())
        self.refused("NotAuthorized", Service((1001, "seat0", HERE)))
        self.refused("NotAuthorized", Service((1000, "", HERE)))
        for change in ({"Active": False}, {"Remote": True}, {"Class": "greeter"}, {"Class": "manager"}, {"Type": "tty"}):
            self.refused("NotAuthorized", Service((1000, "seat0", {**HERE, **change})))
        self.refused("NotAuthorized", Service((1000, "seat0", HERE), broken=True))

    def test_only_connectors_and_offered_steps_are_accepted(self):
        entry = {"output": "eDP-1", "scale": 1.5}
        bad = ["", "x", "[]", "null", "[" * 2000, json.dumps({"screens": []}), json.dumps({"screens": [entry], "path": "/etc"}),
               json.dumps({"screens": [entry, entry]}), json.dumps({"screens": [{**entry, "output": f"DP-{i}"} for i in range(9)]}),
               json.dumps({"screens": [{**entry, "uid": 0}]}), json.dumps({"screens": [entry]}) + " " * 3000, json.dumps({"screens": [7]})]
        bad += [json.dumps({"screens": [{**entry, "output": name}]}) for name in ("", "eDP", "../eDP-1", "eDP-1\n", "eDP-1]\nmode = off", "x" * 60 + "-1", "eDP-١", 5)]
        bad += [json.dumps({"screens": [{**entry, "scale": value}]}) for value in (0, 1.3, 3, "1.5", None, True, float("nan"))]
        for payload in bad: self.refused("InvalidArgument", Service((1000, "seat0", HERE)), payload)

    def test_the_action_is_closed_to_everyone_but_the_agent(self):
        policy = (ROOT / "mkosi.extra/usr/share/polkit-1/actions/org.appmage.subsystem.policy").read_text()
        action = policy.split(f'<action id="{ACTION}">')[1].split("</action>")[0]
        self.assertEqual(re.findall(r"<allow_\w+>(\w+)<", action), ["no", "no", "no"])
        rule = (ROOT / "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules").read_text()
        self.assertIn(f'action.id === "{ACTION}"', rule)


if __name__ == "__main__":
    unittest.main()


def sized(width_mm, height_mm, serial=3, cm_only=False):
    """An EDID whose picture measures WIDTH x HEIGHT mm (first detailed timing), or whole cm only."""
    block = bytearray(edid(serial))
    block[21], block[22] = round(width_mm / 10), round(height_mm / 10)
    if not cm_only:
        block[54:56] = b"\x01\x1d"  # a pixel clock: a detailed timing, not a text descriptor
        block[66], block[67] = width_mm & 0xFF, height_mm & 0xFF
        block[68] = (width_mm >> 8) << 4 | (height_mm >> 8)
    return bytes(block)


class RecommendedScale(Machine):
    """People see a proper screen instead of a tiny one; intelligent in every case."""

    def rec(self, connector, data, mode):
        self.screen(connector, data, mode)
        return scale.recommended(connector, self.drm)

    def test_common_screens_get_what_windows_recommends(self):
        cases = [  # (connector, mm, mode, expected)
            ("eDP-1", (344, 194), "1920x1080", 1.25),   # 15.6" laptop
            ("eDP-2", (309, 174), "1920x1080", 1.5),    # 14" laptop
            ("eDP-3", (286, 179), "2560x1600", 2.0),    # 13.3" 2560x1600
            ("DP-1", (531, 299), "1920x1080", 1.0),     # 24" 1080p
            ("DP-2", (597, 336), "2560x1440", 1.0),     # 27" 1440p
            ("DP-3", (597, 336), "3840x2160", 1.5),     # 27" 4K
            ("eDP-4", (344, 194), "3840x2160", 2.0),    # 15.6" 4K: capped at 200 %
        ]
        for connector, (w, h), mode, expected in cases:
            with self.subTest(connector=connector, mode=mode):
                self.assertEqual(self.rec(connector, sized(w, h), mode), expected)

    def test_unknown_or_unbelievable_sizes_stay_at_100(self):
        self.assertEqual(self.rec("eDP-1", edid(), "1920x1080"), 1.0)                     # no size (projector)
        self.assertEqual(self.rec("HDMI-A-1", sized(1210, 680), "3840x2160"), 1.0)       # a 55" TV
        self.assertEqual(self.rec("DP-1", sized(160, 90), "3840x2160"), 1.0)             # an aspect ratio, not a size
        self.assertEqual(self.rec("DP-2", sized(194, 344), "1920x1080"), 1.0)            # shape doesn't match the mode
        self.assertEqual(self.rec("Virtual-1", sized(344, 194), "1920x1080"), 1.0)       # a VM's display
        self.assertEqual(self.rec("eDP-2", b"not an edid", "1920x1080"), 1.0)

    def test_the_desktop_keeps_at_least_1280_by_720(self):
        self.assertEqual(self.rec("eDP-1", sized(256, 144), "1366x768"), 1.0)   # 11.6" 1366x768: 1.25 leaves 1093x614
        self.assertEqual(self.rec("eDP-2", sized(294, 165), "1920x1080"), 1.5)  # 13.3" 1080p: 1280x720 fits

    def test_whole_centimetres_are_the_fallback(self):
        self.assertEqual(self.rec("eDP-1", sized(344, 194, cm_only=True), "1920x1080"), 1.25)

    def test_the_sign_in_screen_uses_it_when_nothing_was_kept_and_a_kept_scale_wins(self):
        self.screen("eDP-1", sized(344, 194), "1920x1080")
        self.assertEqual(self.greeter(), {"eDP-1": 1.25})
        self.keep(eDP_1=1.0)
        self.assertEqual(self.greeter(), {}, "the person's 100 % wins over the recommendation")

    def test_recommend_prints_every_connected_screen(self):
        self.screen("eDP-1", sized(344, 194), "1920x1080")
        with mock.patch.object(scale, "DRM", self.drm), mock.patch("sys.stdout") as out:
            self.assertEqual(scale.main(["--recommend"]), 0)
        self.assertEqual(json.loads("".join(c.args[0] for c in out.write.call_args_list)), {"eDP-1": 1.25})
