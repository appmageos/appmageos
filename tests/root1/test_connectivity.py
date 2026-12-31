"""Root1's own connectivity probe (First-Run Experience spec §2)."""

from __future__ import annotations

import email.utils
import json
import pathlib
import sys
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import connectivity as c  # noqa: E402

PORTAL = "https://portal.example.test"
HEALTH = PORTAL + c.PORTAL_HEALTH_PATH


def response(status, body=b"", headers=None, elapsed=0.1):
    return {"kind": "response", "status": status, "headers": {k.lower(): v for k, v in (headers or {}).items()},
            "body": body, "elapsed": elapsed}


HEALTHY = response(200, json.dumps({"ok": True, "service": "OSPortal"}).encode())


def fake_request(answers):
    calls = []

    def request(url, timeout):
        calls.append((url, timeout))
        assert timeout > 0, "every probe has a timeout"
        return answers[url]
    request.calls = calls
    return request


def probe(answers, route=True, dns=True, dhcp=None, base=PORTAL):
    request = fake_request(answers)
    result = c.run_probe(route, dns, base, request=request, dhcp_portal_reader=lambda: dhcp)
    return result, request.calls


class ClassificationTests(unittest.TestCase):
    def test_empty_204_then_healthy_portal_is_available(self):
        result, calls = probe({c.PROBE_HTTP_URL: response(204), HEALTH: HEALTHY})
        self.assertEqual(("available", "internet-reachable", None), (result["state"], result["reason"], result["captivePortalUrl"]))
        self.assertEqual([c.PROBE_HTTP_URL, HEALTH], [url for url, _ in calls])

    def test_the_network_never_names_this_computer_as_its_sign_in_page(self):
        own = ("http://127.0.0.1:4036/", "http://localhost/", "http://LOCALHOST./x", "http://a.localhost/", "http://[::1]/", "http://0.0.0.0/",
               "http://[::ffff:127.0.0.1]/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://127.0.0.0x1/",
               "http://127.0.0.1./", "http://%31%32%37.0.0.1/", "http://\uff11\uff12\uff17.0.0.1/", "http://h:99999/", "file:///etc/passwd")
        for address in own:
            with self.subTest(address):
                self.assertEqual(("portal", c.PROBE_HTTP_URL), c.classify_http(response(302, headers={"Location": address})))
                run = mock.Mock(return_value=types.SimpleNamespace(stdout=json.dumps({"CaptivePortal": address})))
                self.assertIsNone(c.networkd_captive_portal(run))
        for address in ("http://192.168.1.1/login", "http://10.0.0.1:8080/", "https://login.hotel.test/", "http://[fe80::1]/", "http://wifi/"):
            self.assertEqual(("portal", address), c.classify_http(response(302, headers={"Location": address})))

    def test_redirect_is_a_captive_portal_with_its_location(self):
        result, calls = probe({c.PROBE_HTTP_URL: response(302, headers={"Location": "https://login.hotel.test/?r=1"})})
        self.assertEqual("blocked", result["state"])
        self.assertEqual("captive-portal", result["reason"])
        self.assertEqual("https://login.hotel.test/?r=1", result["captivePortalUrl"])
        self.assertEqual(1, len(calls), "no HTTPS probe behind a portal")

    def test_relative_location_is_made_absolute(self):
        result, _ = probe({c.PROBE_HTTP_URL: response(307, headers={"Location": "/login"})})
        self.assertEqual("http://connectivity-check.ubuntu.com/login", result["captivePortalUrl"])

    def test_changed_body_or_511_is_blocked_at_the_probe_url(self):
        for answer in (response(200, b"<html>Sign in</html>"), response(204, b"x"), response(511, b"auth")):
            result, _ = probe({c.PROBE_HTTP_URL: answer})
            self.assertEqual(("blocked", c.PROBE_HTTP_URL), (result["state"], result["captivePortalUrl"]))

    def test_unsafe_location_falls_back_to_the_probe_url(self):
        for location in ("javascript:alert(1)", "http://user:pw@evil.test/", "x" * 3000):
            result, _ = probe({c.PROBE_HTTP_URL: response(302, headers={"Location": location})})
            self.assertEqual(c.PROBE_HTTP_URL, result["captivePortalUrl"])

    def test_dhcp_option_114_portal_wins(self):
        result, _ = probe({c.PROBE_HTTP_URL: response(302, headers={"Location": "http://other.test/"})},
                          dhcp="https://portal.cafe.test/")
        self.assertEqual("https://portal.cafe.test/", result["captivePortalUrl"])

    def test_dhcp_portal_counts_when_the_portal_drops_all_traffic(self):
        unreachable = {"kind": "unreachable", "error": "ConnectionRefusedError"}
        result, _ = probe({c.PROBE_HTTP_URL: unreachable, HEALTH: unreachable}, dhcp="https://portal.cafe.test/")
        self.assertEqual(("blocked", "https://portal.cafe.test/"), (result["state"], result["captivePortalUrl"]))

    def test_no_route_or_dns_is_unavailable_without_any_request(self):
        for route, dns, reason in ((False, True, "no-route"), (True, False, "no-dns")):
            result, calls = probe({}, route=route, dns=dns)
            self.assertEqual(("unavailable", reason), (result["state"], result["reason"]))
            self.assertEqual([], calls)

    def test_dns_failure_everywhere_is_unavailable(self):
        dns = {"kind": "dns", "error": "gaierror"}
        result, _ = probe({c.PROBE_HTTP_URL: dns, HEALTH: dns})
        self.assertEqual(("unavailable", "dns-failed"), (result["state"], result["reason"]))

    def test_timeouts_are_unavailable(self):
        timeout = {"kind": "timeout", "error": "timeout"}
        result, _ = probe({c.PROBE_HTTP_URL: timeout, HEALTH: timeout})
        self.assertEqual(("unavailable", "internet-unreachable"), (result["state"], result["reason"]))

    def test_internet_up_portal_down_is_degraded_not_offline(self):
        result, _ = probe({c.PROBE_HTTP_URL: response(204), HEALTH: {"kind": "unreachable", "error": "x"}})
        self.assertEqual(("degraded", "portal-unreachable"), (result["state"], result["reason"]))
        result, _ = probe({c.PROBE_HTTP_URL: response(204), HEALTH: response(502, b"<html>bad gateway</html>")})
        self.assertEqual(("degraded", "portal-answer-unexpected"), (result["state"], result["reason"]))

    def test_slow_portal_is_degraded(self):
        slow = dict(HEALTHY, elapsed=c.SLOW_HTTPS_SECONDS + 1)
        result, _ = probe({c.PROBE_HTTP_URL: response(204), HEALTH: slow})
        self.assertEqual(("degraded", "portal-slow"), (result["state"], result["reason"]))

    def test_neutral_endpoint_down_but_portal_up_is_available(self):
        result, _ = probe({c.PROBE_HTTP_URL: {"kind": "unreachable", "error": "x"}, HEALTH: HEALTHY})
        self.assertEqual("available", result["state"])

    def test_tls_time_error_marks_the_clock_suspect(self):
        result, _ = probe({c.PROBE_HTTP_URL: response(204), HEALTH: {"kind": "tls-time", "error": "SSLCertVerificationError"}})
        self.assertEqual(("degraded", "portal-tls-clock", True), (result["state"], result["reason"], result["clockSuspect"]))

    def test_date_header_far_from_our_clock_marks_the_clock_suspect(self):
        old = email.utils.formatdate(time.time() - 3 * 86400, usegmt=True)
        result, _ = probe({c.PROBE_HTTP_URL: response(204, headers={"Date": old}), HEALTH: HEALTHY})
        self.assertTrue(result["clockSuspect"])
        now = email.utils.formatdate(time.time(), usegmt=True)
        result, _ = probe({c.PROBE_HTTP_URL: response(204, headers={"Date": now}), HEALTH: HEALTHY})
        self.assertFalse(result["clockSuspect"])

    def test_portal_base_is_only_the_resolved_value(self):
        # No default of its own: an unusable resolved value never invents one.
        result, calls = probe({c.PROBE_HTTP_URL: response(204)}, base="not a url")
        self.assertEqual([c.PROBE_HTTP_URL], [url for url, _ in calls])
        self.assertEqual("available", result["state"])
        result, _ = probe({c.PROBE_HTTP_URL: {"kind": "unreachable", "error": "x"}}, base=None)
        self.assertEqual(("unknown", "portal-url-unusable"), (result["state"], result["reason"]))

    def test_networkd_portal_is_read_from_json(self):
        out = json.dumps({"Interfaces": [{"Name": "lo"}, {"Name": "wlan0", "CaptivePortal": "https://wifi.test/login"}]})
        run = mock.Mock(return_value=types.SimpleNamespace(stdout=out))
        self.assertEqual("https://wifi.test/login", c.networkd_captive_portal(run))
        self.assertEqual(3, run.call_args.kwargs["timeout"])
        self.assertIsNone(c.networkd_captive_portal(mock.Mock(side_effect=OSError())))
        self.assertIsNone(c.networkd_captive_portal(mock.Mock(return_value=types.SimpleNamespace(stdout='{"CaptivePortal":"file:///x"}'))))


class FakeGLib:
    def __init__(self):
        self.timeouts, self.idle, self.removed, self._next = {}, [], [], 0

    def timeout_add(self, delay, callback, *args):
        self._next += 1
        self.timeouts[self._next] = (delay, callback, args)
        return self._next

    def source_remove(self, source):
        self.removed.append(source)
        self.timeouts.pop(source, None)

    def idle_add(self, callback, *args):
        self.idle.append((callback, args))


class MonitorTests(unittest.TestCase):
    def monitor(self, results):
        glib = FakeGLib()
        changes = []
        queue = list(results)
        clock = [1_000]
        monitor = c.ConnectivityMonitor(lambda: (True, True), lambda: PORTAL, lambda: changes.append(1),
                                        glib=glib, probe=lambda *a, **k: queue.pop(0), clock=lambda: clock[0], spread=lambda ms: ms)
        return monitor, glib, changes, clock

    def run_once(self, monitor, glib):
        with mock.patch.object(c.threading, "Thread") as thread:
            thread.side_effect = lambda target, args, **_: types.SimpleNamespace(start=lambda: target(*args))
            monitor.start()
        callback, args = glib.idle.pop(0)
        callback(*args)

    def test_unknown_until_probed_and_generation_counts_changes(self):
        monitor, glib, changes, clock = self.monitor([
            {"state": "unavailable", "reason": "internet-unreachable"},
            {"state": "unavailable", "reason": "internet-unreachable"},
            {"state": "blocked", "reason": "captive-portal", "captivePortalUrl": "http://p.test/"},
        ])
        self.assertEqual(("unknown", 0), (monitor.snapshot()["state"], monitor.snapshot()["generation"]))
        self.run_once(monitor, glib)
        self.assertEqual(("unavailable", 1), (monitor.snapshot()["state"], monitor.snapshot()["generation"]))
        clock[0] = 5_000
        self.run_once(monitor, glib)
        self.assertEqual(1, monitor.snapshot()["generation"], "same answer, same generation")
        self.assertEqual(1_000, monitor.snapshot()["since"])
        self.run_once(monitor, glib)
        snap = monitor.snapshot()
        self.assertEqual(("blocked", "http://p.test/", 2, 5_000), (snap["state"], snap["captivePortalUrl"], snap["generation"], snap["since"]))
        self.assertEqual(2, len(changes))

    def test_backoff_doubles_from_30s_to_5min_and_resets_on_network_change(self):
        offline = {"state": "unavailable", "reason": "internet-unreachable"}
        monitor, glib, _, _ = self.monitor([offline] * 8)
        delays = []
        for _ in range(6):
            self.run_once(monitor, glib)
            delays.append(list(glib.timeouts.values())[-1][0])
        self.assertEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000], delays)
        monitor.network_changed()
        self.assertEqual(c.DEBOUNCE_MS, list(glib.timeouts.values())[-1][0])
        self.run_once(monitor, glib)
        self.assertEqual(30_000, list(glib.timeouts.values())[-1][0])

    def test_available_rechecks_slowly(self):
        monitor, glib, _, _ = self.monitor([{"state": "available", "reason": "internet-reachable"}])
        self.run_once(monitor, glib)
        self.assertEqual({c.AVAILABLE_RECHECK_MS, c.WATCH_MS}, {delay for delay, *_ in glib.timeouts.values()})

    def watched(self, states):
        """An available monitor whose packet counters the test moves; returns a function for one look at them."""
        monitor, glib, changes, clock = self.monitor([{"state": state, "reason": "r"} for state in states])
        totals = [0, 0, 0]
        monitor._counters = lambda: tuple(totals)
        self.run_once(monitor, glib)

        def look(repeated=0, unanswered=0, received=0, later=c.WATCH_MS):
            for index, more in enumerate((repeated, unanswered, received)):
                totals[index] += more
            clock[0] += later
            _delay, callback, _args = next(entry for entry in glib.timeouts.values() if entry[0] == c.WATCH_MS)
            with mock.patch.object(monitor, "start", wraps=monitor.start) as start, mock.patch.object(c.threading, "Thread") as thread:
                thread.side_effect = lambda target, args, **_: types.SimpleNamespace(start=lambda: target(*args))
                callback()
                probed = start.called
            if probed:
                done, args = glib.idle.pop(0)
                done(*args)
            return probed
        return monitor, glib, look

    def test_the_internet_goes_away_while_the_cable_stays(self):
        monitor, glib, look = self.watched(["available", "unavailable"])
        self.assertFalse(look(), "nothing was sent")
        self.assertTrue(look(repeated=4))
        self.assertEqual("unavailable", monitor.snapshot()["state"])
        self.assertIn(30_000, [delay for delay, *_ in glib.timeouts.values()], "back online is found as before")

    def test_names_that_get_no_answer_are_a_sign_too(self):
        monitor, _, look = self.watched(["available", "unavailable"])
        self.assertTrue(look(unanswered=3))
        self.assertEqual("unavailable", monitor.snapshot()["state"])

    def test_a_working_connection_that_repeats_packets_is_no_sign(self):
        _, _, look = self.watched(["available"])
        self.assertFalse(look(repeated=50, received=c.ANSWERED_BYTES))
        self.assertFalse(look(repeated=c.UNANSWERED - 1))

    def test_false_alarms_probe_less_and_less_often(self):
        _, _, look = self.watched(["available"] * 40)
        asked = [step * 10 for step in range(1, 181) if look(repeated=9)]
        gaps = [b - a for a, b in zip(asked, asked[1:])]
        self.assertEqual([60, 120, 240, 300, 300, 300], gaps[:6])

    def test_a_false_alarm_does_not_ask_our_portal_and_leaves_the_full_check_alone(self):
        asked = []

        def request(url, _timeout):
            asked.append("portal" if url.startswith(PORTAL) else "neutral")
            return {"kind": "response", "status": 200, "headers": {}, "body": b'{"ok": true}', "elapsed": 0.1} if asked[-1] == "portal" \
                else {"kind": "response", "status": 204, "headers": {}, "body": b"", "elapsed": 0.1}
        monitor, glib, look = self.watched(["available"])
        monitor._probe = lambda *a, **k: c.run_probe(*a, request=request, dhcp_portal_reader=lambda: None, **k)
        full = monitor._timer
        self.assertEqual(c.AVAILABLE_RECHECK_MS, glib.timeouts[full][0])
        probes = sum(look(repeated=9) for _ in range(360))  # an hour
        self.assertGreater(probes, 10)
        self.assertEqual({"neutral"}, set(asked))
        self.assertEqual(full, monitor._timer, "the full check stays where it was")
        self.assertIn(full, glib.timeouts)
        self.assertEqual("available", monitor.snapshot()["state"])

    def test_an_alarm_that_is_true_asks_the_portal_too_and_probes_sooner(self):
        monitor, glib, look = self.watched(["available"])
        monitor._probe = lambda *a, **k: c.run_probe(*a, request=lambda *_: {"kind": "timeout"}, dhcp_portal_reader=lambda: None, **k)
        full = monitor._timer
        self.assertTrue(look(repeated=9))
        self.assertEqual("unavailable", monitor.snapshot()["state"])
        self.assertNotIn(full, glib.timeouts)
        self.assertEqual(30_000, glib.timeouts[monitor._timer][0])

    def test_waits_are_spread_and_never_shorter(self):
        waits = {c.spread(c.AVAILABLE_RECHECK_MS) for _ in range(200)}
        self.assertGreater(len(waits), 100)
        self.assertTrue(all(c.AVAILABLE_RECHECK_MS <= wait <= c.AVAILABLE_RECHECK_MS * 1.25 for wait in waits))

    def test_only_an_available_state_looks_at_the_counters(self):
        monitor, glib, look = self.watched(["available", "unavailable"])
        look(repeated=9)
        _delay, callback, _args = next(entry for entry in glib.timeouts.values() if entry[0] == c.WATCH_MS)
        self.assertFalse(callback(), "the timer ends")
        self.assertIsNone(monitor._watch)

    def test_the_kernels_tables_are_read_and_a_missing_one_is_no_sign(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            snmp, dev = pathlib.Path(directory, "snmp"), pathlib.Path(directory, "dev")
            snmp.write_text("Tcp: RtoAlgorithm MaxConn RetransSegs\nTcp: 1 -1 7\nUdp: InDatagrams NoPorts OutDatagrams\nUdp: 10 2 20\n")
            dev.write_text("Inter-|   Receive\n face |bytes    packets\n    lo: 999 1 0\n  eth0: 100 1 0\nwlan0:5 1 0\n")
            none, snmp6 = pathlib.Path(directory, "none"), pathlib.Path(directory, "snmp6")
            self.assertEqual((7, 8, 105), c.packet_counters(snmp, dev, none), "a computer without IPv6")
            snmp6.write_text("Ip6InReceives 5\nUdp6InDatagrams 1\nUdp6NoPorts 1\nUdp6OutDatagrams 9\n")
            self.assertEqual((7, 15, 105), c.packet_counters(snmp, dev, snmp6), "IPv6 datagrams count too")
            self.assertIsNone(c.packet_counters(snmp, pathlib.Path(directory, "none")))
        self.assertFalse(c.looks_cut_off(None, (9, 9, 0)))
        self.assertFalse(c.looks_cut_off((0, 0, 0), None))

    def test_resume_probes_and_sleep_does_not(self):
        monitor, glib, _, _ = self.monitor([])
        with mock.patch.object(monitor, "start") as start:
            monitor.resumed(True)
            start.assert_not_called()
            monitor.resumed(False)
            start.assert_called_once_with("resume")

    def test_overlapping_triggers_run_one_probe_then_one_more(self):
        monitor, glib, _, _ = self.monitor([{"state": "available", "reason": "r"}] * 2)
        started = []
        with mock.patch.object(c.threading, "Thread") as thread:
            thread.side_effect = lambda target, args, **_: types.SimpleNamespace(start=lambda: started.append((target, args)))
            monitor.start()
            monitor.start()
            self.assertEqual(1, len(started))
            target, args = started.pop()
            target(*args)
            callback, cargs = glib.idle.pop(0)
            callback(*cargs)
            self.assertEqual(1, len(started), "the pending trigger runs once afterwards")

    def test_a_probe_crash_publishes_unknown_never_offline(self):
        glib = FakeGLib()
        monitor = c.ConnectivityMonitor(lambda: (True, True), lambda: PORTAL, lambda: None, glib=glib,
                                        probe=mock.Mock(side_effect=RuntimeError("boom")))
        monitor._worker(True, True, PORTAL)
        callback, args = glib.idle.pop(0)
        callback(*args)
        self.assertEqual("unknown", monitor.snapshot()["state"])

    def test_a_failure_while_publishing_does_not_stop_the_probe_for_good(self):
        monitor, glib, _, _ = self.monitor([{"state": "unavailable", "reason": "internet-unreachable"},
                                            {"state": "available", "reason": "internet-reachable"}])
        monitor._on_change = mock.Mock(side_effect=OSError("no space left"))
        with self.assertRaises(OSError):
            self.run_once(monitor, glib)
        self.assertEqual(1, len(glib.timeouts), "the next probe is scheduled")
        monitor._on_change = lambda: None
        self.run_once(monitor, glib)
        self.assertEqual("available", monitor.snapshot()["state"])


class PlatformWiringTests(unittest.TestCase):
    def test_platform_reads_no_network_manager_for_internet(self):
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/platform.py").read_text()
        self.assertNotIn('"Connectivity"', source)
        self.assertIn("ConnectivityMonitor", source)
        self.assertIn("resolve_portal_url", source)
        for name in ("org.freedesktop.network1.Link", "org.freedesktop.resolve1.Manager", "net.connman.iwd.Station", "PrepareForSleep"):
            self.assertIn(name, source)

    def test_platform_payload_carries_the_connectivity_contract(self):
        import tempfile
        from appmage_dbus_server.platform import PlatformOperations
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            service = types.SimpleNamespace(bus=types.SimpleNamespace(add_signal_receiver=lambda *a, **k: None),
                                            log=types.SimpleNamespace(event=lambda *a, **k: None))
            with mock.patch.object(PlatformOperations, "_network", return_value=(["eth0"], True, True)):
                platform = PlatformOperations(service, root / "missing", root / "state.json")
                platform.connectivity.apply({"state": "blocked", "reason": "captive-portal", "captivePortalUrl": "http://p.test/"})
                payload = platform.refresh(emit=False)
        self.assertEqual({"state", "reason", "captivePortalUrl", "clockSuspect", "since", "generation"}, set(payload["connectivity"]))
        self.assertEqual("blocked", payload["connectivity"]["state"])
        self.assertEqual("blocked", payload["operational"]["network.internet"]["state"])
        self.assertEqual("http://p.test/", payload["operational"]["network.internet"]["evidence"]["captivePortalUrl"])


if __name__ == "__main__":
    unittest.main()
