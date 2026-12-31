from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import platform as platform_module
from appmage_dbus_server.platform import PlatformOperations


class PlatformStateTests(unittest.TestCase):
    def test_worker_refresh_idle_source_is_strictly_one_shot(self):
        platform=PlatformOperations.__new__(PlatformOperations)
        platform.refresh=mock.Mock(return_value={"truthy":"payload"})
        self.assertFalse(platform._refresh_idle())
        platform.refresh.assert_called_once_with()

    def test_the_battery_of_a_mouse_is_not_the_computers(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(platform_module, "POWER_SUPPLIES", pathlib.Path(directory)):
            def supply(name, **values):
                (pathlib.Path(directory) / name).mkdir()
                for key, value in values.items(): (pathlib.Path(directory) / name / key).write_text(f"{value}\n")
            supply("hidpp_battery_0", type="Battery", scope="Device", capacity=9, status="Discharging")
            self.assertEqual("no-battery", PlatformOperations._power()[1])
            supply("BAT0", type="Battery", scope="System", capacity=80, status="Discharging")
            state, reason, facts = PlatformOperations._power()
            self.assertEqual(("available", "power-sufficient", 80), (state, reason, facts["capacityPercent"]))
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(platform_module, "POWER_SUPPLIES", pathlib.Path(directory)):
            (pathlib.Path(directory) / "BAT0").mkdir()  # many computers name no scope
            for key, value in {"type": "Battery", "capacity": 9, "status": "Discharging"}.items(): (pathlib.Path(directory) / "BAT0" / key).write_text(f"{value}\n")
            self.assertEqual(("degraded", "battery-low"), PlatformOperations._power()[:2])

    def test_provider_probe_targets_only_validated_https_origins(self):
        platform=PlatformOperations.__new__(PlatformOperations)
        records=[{"provider":"s3","endpoint":"https://s3.example.test"},
                 {"provider":"s3","endpoint":"http://unsafe.example"},
                 {"provider":"google-drive"},{"provider":"microsoft-drive"}]
        platform.service=types.SimpleNamespace(storage_accounts=types.SimpleNamespace(store=types.SimpleNamespace(list=lambda:records)))
        self.assertEqual([("graph.microsoft.com",443),("s3.example.test",443),("www.googleapis.com",443)],platform._probe_origins())

    def test_generations_change_only_when_operational_facts_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            static = root / "static.json"
            static.write_text(json.dumps({"schemaVersion": 1, "capabilities": {
                "storage.rclone": {"state": "available"}}}))
            events = []
            service = types.SimpleNamespace(
                bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
                log=types.SimpleNamespace(event=lambda *a, **k: None),
                PlatformStateChanged=lambda payload: events.append(json.loads(payload)),
            )
            with mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)), \
                 mock.patch.object(PlatformOperations, "_internet", return_value=("available", "connectivity-full")):
                platform = PlatformOperations(service, static, root / "state.json")
                first = platform.refresh()
                second = platform.refresh()
            self.assertEqual(first["generation"], second["generation"])
            self.assertEqual("available", second["operational"]["storage.objectAccounts"]["state"])
            self.assertIn("security.signatures",second["operational"])
            self.assertIn("security.scanner",second["operational"])
            self.assertIn("firewall.policy",second["operational"])
            self.assertIn("supernet.gateway",second["operational"])
            self.assertEqual([], events)

    def test_a_metered_connection_is_read_as_metered(self):
        # NetworkManager's NMMetered: 0 unknown, 1 yes, 2 no, 3 guessed yes, 4 guessed no.
        platform = PlatformOperations.__new__(PlatformOperations)
        platform.service = types.SimpleNamespace(bus=mock.Mock())
        expected = {0: "unknown", 1: "degraded", 2: "available", 3: "degraded", 4: "available"}
        for value, state in expected.items():
            with mock.patch("appmage_dbus_server.platform.dbus") as bus:
                bus.Interface.return_value.Get.return_value = value
                self.assertEqual(state, platform._metered()[0], value)

    def test_a_wifi_adapter_is_seen_by_its_kernel_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "eth0").mkdir()
            self.assertFalse(PlatformOperations._wifi_adapter(root))
            (root / "wlan0/phy80211").mkdir(parents=True)
            self.assertTrue(PlatformOperations._wifi_adapter(root))

    def test_plugging_in_a_wifi_adapter_is_a_new_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            service = types.SimpleNamespace(bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
                                            log=types.SimpleNamespace(event=lambda *a, **k: None), PlatformStateChanged=lambda payload: None)
            with mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)), \
                 mock.patch.object(PlatformOperations, "_wifi_adapter", side_effect=[False, False, True]):
                platform = PlatformOperations(service, root / "none.json", root / "state.json")
                without, plugged = platform.refresh(), platform.refresh()
            self.assertEqual("unavailable", without["operational"]["network.wifiAdapter"]["state"])
            self.assertEqual("available", plugged["operational"]["network.wifiAdapter"]["state"])
            self.assertGreater(plugged["generation"], without["generation"])

    def test_a_changed_snapshot_is_a_new_generation(self):
        # 0.3.0 test laptop, 2026-12-18: the GPU came after the boot snapshot; the refreshed snapshot said
        # desktop.drm available, but the generation stayed and sessions kept refusing Boxes.
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            static = root / "static.json"
            snapshot = lambda drm: static.write_text(json.dumps({"schemaVersion": 1, "capabilities": {
                "storage.rclone": {"state": "available", "usable": True},
                "desktop.drm": {"state": "available" if drm else "unavailable", "usable": drm}}}))
            service = types.SimpleNamespace(
                bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
                log=types.SimpleNamespace(event=lambda *a, **k: None),
                PlatformStateChanged=lambda payload: None,
            )
            with mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)), \
                 mock.patch.object(PlatformOperations, "_internet", return_value=("available", "connectivity-full")):
                platform = PlatformOperations(service, static, root / "state.json")
                snapshot(False)
                before = platform.refresh()
                snapshot(True)
                after = platform.refresh()
            self.assertGreater(after["generation"], before["generation"])
            self.assertTrue(after["static"]["capabilities"]["desktop.drm"]["usable"])

    def _platform(self, root, events, state="state.json"):
        service = types.SimpleNamespace(
            bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
            log=types.SimpleNamespace(event=lambda *a, **k: None),
            PlatformStateChanged=lambda payload: events.append(json.loads(payload)))
        return PlatformOperations(service, root / "missing", root / state)

    def test_back_online_is_sent_even_when_a_silent_refresh_saw_it_first(self):
        # The storage scheduler refreshes with emit=False from its own thread. Between the probe's
        # new state and its on_change refresh, that took the change and no session ever heard it.
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)):
            events = []
            platform = self._platform(pathlib.Path(directory), events)
            monitor = platform.connectivity
            monitor.apply({"state": "unavailable", "reason": "internet-unreachable"})
            events.clear()
            on_change = monitor._on_change
            monitor._on_change = lambda: (platform.refresh(emit=False), on_change())
            monitor.apply({"state": "available", "reason": "internet-reachable"})
            self.assertEqual(["available"], [event["connectivity"]["state"] for event in events])

    def test_a_change_first_seen_by_a_reader_reaches_every_session(self):
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)):
            events = []
            platform = self._platform(pathlib.Path(directory), events)
            platform.connectivity.state = {**platform.connectivity.state, "state": "available", "reason": "internet-reachable"}
            answer = json.loads(platform.get())
            self.assertEqual("available", answer["connectivity"]["state"])
            self.assertEqual([answer["generation"]], [event["generation"] for event in events])

    def test_a_change_whose_write_failed_is_sent_by_the_next_refresh(self):
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)):
            events = []
            platform = self._platform(pathlib.Path(directory), events)
            with mock.patch("appmage_dbus_server.platform.os.replace", side_effect=OSError("no space")):
                with self.assertRaises(OSError):
                    platform.connectivity.apply({"state": "available", "reason": "internet-reachable"})
            self.assertEqual([], events)
            platform.refresh()
            self.assertEqual(["available"], [event["connectivity"]["state"] for event in events])

    def test_the_payload_says_when_the_internet_was_last_probed(self):
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)):
            platform = self._platform(pathlib.Path(directory), [])
            self.assertEqual(0, platform.refresh()["connectivityCheckedAt"])
            platform.connectivity.apply({"state": "unavailable", "reason": "no-route"})
            self.assertGreater(platform.refresh()["connectivityCheckedAt"], 0)

    def test_another_network_is_a_change_even_when_the_internet_state_is_not(self):
        # A new Wi-Fi with internet before and after: a channel waiting minutes to retry must hear it.
        home, office = (("wlan0", "0101A8C0", "192.168.1.7"),), (("wlan0", "0100000A", "10.0.0.9"),)
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(PlatformOperations, "_network", return_value=(["wlan0"], True, True)), \
             mock.patch.object(PlatformOperations, "_network_identity", return_value=home, create=True) as identity:
            events = []
            platform = self._platform(pathlib.Path(directory), events)
            first = platform.refresh()["networkChangedAt"]
            self.assertGreater(first, 0)
            self.assertEqual(first, platform.refresh()["networkChangedAt"])
            identity.return_value = office
            platform.refresh()
            self.assertGreater(events[-1]["networkChangedAt"], first)
            second = events[-1]["networkChangedAt"]
            identity.return_value = ()
            self.assertEqual(second, platform.refresh()["networkChangedAt"], "leaving is not arriving")
            identity.return_value = office
            self.assertGreater(platform.refresh()["networkChangedAt"], second)
            self.assertNotIn("10.0.0.9", (pathlib.Path(directory) / "state.json").read_text())

    def test_the_watcher_listens_before_it_reads(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-rootctl").read_text()
        watch = source[source.index('elif command == "platform-watch" and'):source.index('elif command == "disk-inventory" and')]
        self.assertLess(watch.index("connect_to_signal"), watch.index("PlatformGetState"))

    def test_missing_static_snapshot_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            service = types.SimpleNamespace(
                bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
                log=types.SimpleNamespace(event=lambda *a, **k: None),
            )
            with mock.patch.object(PlatformOperations, "_network", return_value=([], False, False)), \
                 mock.patch.object(PlatformOperations, "_internet", return_value=("unknown", "manager-state-unavailable")):
                state = PlatformOperations(service, pathlib.Path(directory) / "missing", pathlib.Path(directory) / "state").refresh()
            self.assertEqual("unknown", state["operational"]["storage.objectAccounts"]["state"])


if __name__ == "__main__": unittest.main()
