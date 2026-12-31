"""The one answer to "can this machine reach the internet?"

First-Run Experience and Connectivity spec §2. The image ships no
NetworkManager, so Root1 runs its own probe:

1. Pre-checks from local state only: a default route and a configured
   resolver. Without them the state is ``unavailable`` at once.
2. A plain-HTTP GET to a neutral endpoint that answers ``204 No Content``
   (``PROBE_HTTP_URL``). A redirect, ``511`` or any other answer with a body
   means a captive portal: ``blocked``, with ``captivePortalUrl`` from the
   ``Location`` header (or the DHCP option 114 / RA portal URL systemd-networkd
   learnt, which wins when present).
3. HTTPS to OSPortal's liveness route (``/public/machine/health``). Success is
   ``available``; slow, or an answer that is not OSPortal's, is ``degraded``.
   The portal base comes from ``system_config.resolve_portal_url()``, the one
   resolver (OSPortal URL Resolution spec, rule 2: a module of this same
   daemon imports it). An unusable value makes the state ``unknown``.

Why that plain-HTTP endpoint: step 2 must not be our own portal, or a portal
outage would read as "no internet" and the Assistant could not tell
``offline`` from ``portal-unreachable``. ``connectivity-check.ubuntu.com`` is
the neutral, distribution-run endpoint NetworkManager uses on Ubuntu for this
exact purpose: it answers 204 with an empty body over plain HTTP on IPv4 and
IPv6, captive portals recognise and intercept it, and it is not an advertising
or analytics service. Only the fixed URL and a fixed User-Agent are sent.

The probe never runs on the D-Bus thread: ``ConnectivityMonitor`` runs it in a
worker thread with a timeout on every connection and hands the result back to
the GLib loop. While the state is not ``available`` it re-runs with backoff
from 30 s to 5 min; while ``available`` it re-validates every 15 min. Network
changes (iwd, networkd, resolved) and resume re-run it at once and reset the
backoff.

The internet can also go away while the link stays (the router lost its line):
nothing here changes then. So while the state is ``available`` the monitor looks
every 10 s at the kernel's own packet counters, which sends nothing: programs
that send again and again and get no answer are the sign, and it asks the
neutral endpoint of step 2 at once. Our portal is asked only when that one does
not answer as it should: a computer that is online asks the portal once in 15 to
19 minutes, however often its programs send in vain. Every wait has a random
part, so that many computers do not ask at the same moment.
"""

from __future__ import annotations

import email.utils
import http.client
import ipaddress
import json
import random
import socket
import ssl
import subprocess
import threading
import time
import urllib.parse

PROBE_HTTP_URL = "http://connectivity-check.ubuntu.com/"
PORTAL_HEALTH_PATH = "/public/machine/health"
USER_AGENT = "AppMageOS-Connectivity/1"
HTTP_TIMEOUT = 5.0
HTTPS_TIMEOUT = 6.0
SLOW_HTTPS_SECONDS = 3.0
MAX_BODY = 64 * 1024
CLOCK_SKEW_SECONDS = 24 * 60 * 60
BACKOFF_MIN_MS = 30_000
BACKOFF_MAX_MS = 300_000
AVAILABLE_RECHECK_MS = 15 * 60_000
DEBOUNCE_MS = 1_500
# While available: how often the packet counters are read, what counts as "sent without an answer" in one interval
# (repeated TCP segments, or datagrams that nothing came back for), and how much incoming traffic says all is well.
WATCH_MS = 10_000
UNANSWERED = 3
ANSWERED_BYTES = 64 * 1024
# After a probe that found the internet there, the next one the counters ask for waits: a poor Wi-Fi also repeats packets.
FALSE_ALARM_MIN_MS = 60_000
FALSE_ALARM_MAX_MS = 5 * 60_000
STATES = ("available", "degraded", "blocked", "unavailable", "unknown")


def now_ms():
    return int(time.time() * 1000)


def _safe_url(value, base=None):
    """An http(s) URL without credentials, at most 2 KiB, or None."""
    if not isinstance(value, str) or not value.strip() or len(value) > 2048:
        return None
    url = urllib.parse.urljoin(base, value.strip()) if base else value.strip()
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
        return None
    return url


def _sign_in_url(value, base=None):
    """``_safe_url`` for an address the network names, which the Browser opens: never this computer's own.
    A host that only looks like a number ("127.1", "0x7f000001") is refused, because browsers read it as one."""
    url = _safe_url(value, base)
    try:
        host = urllib.parse.urlsplit(url).hostname.rstrip(".") if url else ""
        urllib.parse.urlsplit(url or "").port  # an impossible port raises
    except ValueError:
        return None
    # A browser also reads other digits and dots ("１２７。0.0.1") as these.
    if not host or not host.isascii() or "%" in host or host == "localhost" or host.endswith(".localhost"):
        return None
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        last = host.rsplit(".", 1)[-1]
        return None if last.isdigit() or last.startswith("0x") else url
    address = getattr(address, "ipv4_mapped", None) or address
    return None if address.is_loopback or address.is_unspecified else url


def _request(url, timeout, method="GET"):
    """One bounded HTTP(S) request without following redirects.

    Returns ``{"kind": "response", status, headers, body, elapsed}`` or
    ``{"kind": "dns"|"tls"|"tls-time"|"timeout"|"unreachable", "error"}``.
    """
    # unsigned-download: a connectivity probe, the answer is only looked at
    parts = urllib.parse.urlsplit(url)
    started = time.monotonic()
    connection = None
    try:
        if parts.scheme == "https":
            connection = http.client.HTTPSConnection(parts.hostname, parts.port or 443, timeout=timeout,
                                                     context=ssl.create_default_context())
        else:
            connection = http.client.HTTPConnection(parts.hostname, parts.port or 80, timeout=timeout)
        path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        connection.request(method, path, headers={"User-Agent": USER_AGENT, "Cache-Control": "no-cache",
                                                  "Connection": "close"})
        response = connection.getresponse()
        body = response.read(MAX_BODY)
        return {"kind": "response", "status": response.status,
                "headers": {key.lower(): value for key, value in response.getheaders()},
                "body": body, "elapsed": time.monotonic() - started}
    except socket.gaierror as error:
        return {"kind": "dns", "error": type(error).__name__}
    except ssl.SSLCertVerificationError as error:
        text = str(getattr(error, "verify_message", "") or error).lower()
        kind = "tls-time" if ("not yet valid" in text or "expired" in text) else "tls"
        return {"kind": kind, "error": type(error).__name__}
    except ssl.SSLError as error:
        return {"kind": "tls", "error": type(error).__name__}
    except (socket.timeout, TimeoutError) as error:
        return {"kind": "timeout", "error": type(error).__name__}
    except (OSError, http.client.HTTPException) as error:
        return {"kind": "unreachable", "error": type(error).__name__}
    finally:
        if connection is not None:
            try:
                connection.close()
            except Exception:
                pass


def classify_http(result, probe_url=PROBE_HTTP_URL):
    """Step 2: ``("ok"|"portal"|"inconclusive"|"dns"|"unreachable", portal_url)``."""
    kind = result.get("kind")
    if kind == "dns":
        return "dns", None
    if kind != "response":
        return "unreachable", None
    status = int(result.get("status") or 0)
    if status == 204 and not result.get("body"):
        return "ok", None
    if status in {301, 302, 303, 307, 308}:
        location = _sign_in_url(result.get("headers", {}).get("location"), probe_url)
        return "portal", location or probe_url
    if status == 511 or 200 <= status < 300:
        # The portal served its own page in place of the empty 204: opening the
        # probe URL in a browser shows that page again.
        return "portal", probe_url
    return "inconclusive", None


def classify_https(result, slow_seconds=SLOW_HTTPS_SECONDS):
    """Step 3: ``"ok"|"slow"|"foreign"|"tls"|"tls-time"|"dns"|"unreachable"``."""
    kind = result.get("kind")
    if kind != "response":
        return {"timeout": "unreachable"}.get(kind, kind or "unreachable")
    try:
        body = json.loads(result.get("body") or b"null")
    except (ValueError, UnicodeDecodeError):
        body = None
    if int(result.get("status") or 0) != 200 or not isinstance(body, dict) or body.get("ok") is not True:
        return "foreign"
    return "slow" if float(result.get("elapsed") or 0) > slow_seconds else "ok"


def clock_suspect(http_result, https_kind, now=None):
    """True when TLS rejected the portal's certificate as not yet valid or
    expired, or a plain-HTTP answer's Date differs from ours by over a day."""
    if https_kind == "tls-time":
        return True
    date = (http_result or {}).get("headers", {}).get("date")
    if not date:
        return False
    try:
        remote = email.utils.parsedate_to_datetime(date).timestamp()
    except (TypeError, ValueError, IndexError, OverflowError):
        return False
    return abs((now if now is not None else time.time()) - remote) > CLOCK_SKEW_SECONDS


def decide(route, dns, http_kind, https_kind, portal_url=None, dhcp_portal=None):
    """Combine the steps into ``(state, reason, captivePortalUrl)``."""
    if not route:
        return "unavailable", "no-route", None
    if not dns:
        return "unavailable", "no-dns", None
    if http_kind == "portal":
        return "blocked", "captive-portal", dhcp_portal or portal_url
    if https_kind == "ok":
        return "available", "internet-reachable", None
    if https_kind == "slow":
        return "degraded", "portal-slow", None
    if https_kind == "unconfigured":
        return ("available", "internet-reachable-portal-unknown", None) if http_kind == "ok" else ("unknown", "portal-url-unusable", None)
    if http_kind == "ok":
        # The internet answers; our portal does not (down, intercepted or a
        # TLS problem). Features that need only the internet may proceed.
        reason = {"tls-time": "portal-tls-clock", "tls": "portal-tls-failed",
                  "foreign": "portal-answer-unexpected"}.get(https_kind, "portal-unreachable")
        return "degraded", reason, None
    if http_kind == "inconclusive":
        return "degraded", "limited-connectivity", None
    if dhcp_portal:
        return "blocked", "captive-portal", dhcp_portal
    if http_kind == "dns" and https_kind in {"dns", "unreachable"}:
        return "unavailable", "dns-failed", None
    return "unavailable", "internet-unreachable", None


def _udp6_unanswered(snmp6):
    """The same for IPv6, whose datagrams have a table of their own (TCP has one for both). 0 without IPv6."""
    try:
        with open(snmp6, encoding="ascii") as file:
            table = dict(line.split() for line in file)
        return int(table["Udp6OutDatagrams"]) - int(table["Udp6InDatagrams"]) - int(table["Udp6NoPorts"])
    except (OSError, ValueError, KeyError):
        return 0


def packet_counters(snmp="/proc/net/snmp", dev="/proc/net/dev", snmp6="/proc/net/snmp6"):
    """``(repeated, unanswered, received)`` since the start: TCP segments sent again, datagrams sent minus datagrams that
    arrived, and bytes received on every interface but loopback. None when the kernel's tables can't be read."""
    try:
        with open(snmp, encoding="ascii") as file:
            lines = [line.split() for line in file]
        with open(dev, encoding="ascii") as file:
            interfaces = [line.split(":", 1) for line in file if ":" in line]
        table = {}
        for names, values in zip(lines[::2], lines[1::2]):
            table[names[0]] = dict(zip(names[1:], map(int, values[1:])))
        udp = table["Udp:"]
        received = sum(int(values.split()[0]) for name, values in interfaces if name.strip() != "lo")
        return table["Tcp:"]["RetransSegs"], udp["OutDatagrams"] - udp["InDatagrams"] - udp["NoPorts"] + _udp6_unanswered(snmp6), received
    except (OSError, ValueError, KeyError, IndexError):
        return None


def looks_cut_off(before, now):
    """Whether programs sent without an answer between two readings of ``packet_counters``."""
    if not before or not now:
        return False
    repeated, unanswered, received = (b - a for a, b in zip(before, now))
    return received < ANSWERED_BYTES and max(repeated, unanswered) >= UNANSWERED


def networkd_captive_portal(run=subprocess.run):
    """The portal URL networkd learnt from DHCPv4 option 114, DHCPv6 or an RA,
    when it has one (systemd >= 254 reports it as ``CaptivePortal``)."""
    try:
        completed = run(["networkctl", "--json=short", "list"], capture_output=True, text=True, timeout=3, check=False)
        data = json.loads(completed.stdout or "null")
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    stack = [data]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            value = item.get("CaptivePortal")
            url = _sign_in_url(value) if isinstance(value, str) else None
            if url:
                return url
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)
    return None


def spread(delay_ms):
    """The wait plus up to a quarter, at random."""
    return int(delay_ms * random.uniform(1, 1.25))


def portal_health_url(portal_base):
    base = _safe_url(portal_base)
    if not base:
        return None
    return base.rstrip("/") + PORTAL_HEALTH_PATH


def run_probe(route, dns, portal_base, request=_request, dhcp_portal_reader=networkd_captive_portal,
              probe_url=PROBE_HTTP_URL, now=None, alarm=False):
    """One full probe; pure apart from the injected ``request``. None for an ``alarm`` that was false: the neutral
    endpoint answers, and the portal was not asked."""
    if not route or not dns:
        state, reason, portal = decide(route, dns, None, None)
        return {"state": state, "reason": reason, "captivePortalUrl": portal, "clockSuspect": False}
    http_result = request(probe_url, HTTP_TIMEOUT)
    http_kind, location = classify_http(http_result, probe_url)
    if alarm and http_kind == "ok":
        return None
    dhcp_portal = dhcp_portal_reader() if http_kind in {"portal", "dns", "unreachable"} else None
    https_kind = None
    if http_kind != "portal":
        health = portal_health_url(portal_base)
        https_kind = classify_https(request(health, HTTPS_TIMEOUT)) if health else "unconfigured"
    state, reason, portal = decide(route, dns, http_kind, https_kind, location, dhcp_portal)
    return {"state": state, "reason": reason, "captivePortalUrl": portal,
            "clockSuspect": clock_suspect(http_result, https_kind, now)}


class ConnectivityMonitor:
    """Owns the connectivity state: schedules probes and publishes results.

    ``facts()`` returns ``(route, dns)`` from local state; ``portal_base()``
    returns the resolved OSPortal URL; ``on_change()`` runs on the GLib loop
    after the published state changed. ``glib`` is injectable for tests.
    """

    def __init__(self, facts, portal_base, on_change, glib=None, probe=run_probe, clock=now_ms, counters=packet_counters,
                 spread=spread):
        if glib is None:
            from gi.repository import GLib as glib  # noqa: N813 - the module itself
        self._glib, self._facts, self._portal_base = glib, facts, portal_base
        self._on_change, self._probe, self._clock, self._spread = on_change, probe, clock, spread
        self._lock = threading.Lock()
        self._running = False
        self._pending = False
        self._timer = None
        self._debounce = None
        self._backoff = BACKOFF_MIN_MS
        self._last_run = 0
        self._counters, self._seen, self._watch = counters, None, None
        self._alarm_wait, self._alarm_after, self._alarmed = FALSE_ALARM_MIN_MS, 0, False
        self.generation = 0
        self.state = {"state": "unknown", "reason": "not-probed", "captivePortalUrl": None,
                      "clockSuspect": False, "since": clock(), "generation": 0}

    def snapshot(self):
        with self._lock:
            return dict(self.state)

    @property
    def checked_at(self):
        """When the last probe ended (ms, wall clock); 0 before the first."""
        return self._last_run

    # ---- triggers (GLib loop) ------------------------------------------------

    def network_changed(self, *_args, **_kwargs):
        """iwd / networkd / resolved changed: re-probe soon, backoff reset."""
        self._backoff = BACKOFF_MIN_MS
        if self._debounce is not None:
            self._glib.source_remove(self._debounce)
        self._debounce = self._glib.timeout_add(DEBOUNCE_MS, self._debounced)

    def _debounced(self):
        self._debounce = None
        self.start("network-changed")
        return False

    def resumed(self, sleeping, *_args, **_kwargs):
        """login1 PrepareForSleep(false): the machine woke; check again."""
        if not bool(sleeping):
            self._backoff = BACKOFF_MIN_MS
            self.start("resume")

    def recheck(self, min_age_ms=10_000):
        """An explicit request (PlatformRefresh): probe unless one just ran."""
        if self._clock() - self._last_run >= min_age_ms:
            self.start("requested")

    # ---- packets without an answer (GLib loop) ---------------------------------

    def _watch_packets(self):
        """Reads the counters only while available; every other state probes by itself soon."""
        if self.state["state"] != "available":
            self._watch, self._seen = None, None
            return False
        before, self._seen = self._seen, self._counters()
        if not self._running and self._clock() >= self._alarm_after and looks_cut_off(before, self._seen):
            self._alarmed = True
            self.start("no-answers", alarm=True)
        return True

    def _after_alarm(self, state):
        alarmed, self._alarmed = self._alarmed, False
        if state != "available":
            self._alarm_wait, self._alarm_after = FALSE_ALARM_MIN_MS, 0
        elif alarmed:
            self._alarm_after = self._clock() + self._alarm_wait
            self._alarm_wait = min(FALSE_ALARM_MAX_MS, self._alarm_wait * 2)

    # ---- probe ---------------------------------------------------------------

    def start(self, _cause="scheduled", alarm=False):
        with self._lock:
            if self._running:
                self._pending = True
                return False
            self._running = True
        # A false alarm leaves the full check where it is, or frequent ones would put it off for ever.
        if self._timer is not None and not alarm:
            self._glib.source_remove(self._timer)
            self._timer = None
        try:
            route, dns = self._facts()
        except Exception:
            route, dns = True, True
        try:
            base = self._portal_base()
        except Exception:
            base = None
        try:
            threading.Thread(target=self._worker, args=(route, dns, base, alarm), name="connectivity-probe", daemon=True).start()
        except RuntimeError:
            # No thread to spare now: try again on the timer, never stay "running".
            with self._lock:
                self._running = False
            self._schedule()
        return False

    def _worker(self, route, dns, base, alarm=False):
        try:
            result = self._probe(route, dns, base, alarm=True) if alarm else self._probe(route, dns, base)
        except Exception:
            result = {"state": "unknown", "reason": "probe-failed", "captivePortalUrl": None, "clockSuspect": False}
        self._glib.idle_add(self._finish, result)

    def _finish(self, result):
        try:
            if result is None:
                self._after_alarm("available")
            else:
                self.apply(result)
        finally:
            # Also when publishing the change failed: a monitor left "running" never probes
            # again, and the last state ("no internet") would stand until Root1 restarts.
            with self._lock:
                self._running = False
                again, self._pending = self._pending, False
            if again:
                self.start("pending")
            else:
                self._schedule()
        return False

    def apply(self, result):
        """Publish a probe result; returns True when the state changed."""
        state = result.get("state") if result.get("state") in STATES else "unknown"
        published = {"state": state, "reason": str(result.get("reason") or "unknown"),
                     "captivePortalUrl": result.get("captivePortalUrl") if state == "blocked" else None,
                     "clockSuspect": bool(result.get("clockSuspect"))}
        self._last_run = self._clock()
        with self._lock:
            current = self.state
            changed = any(current[key] != published[key] for key in published)
            if changed:
                self.generation += 1
                since = current["since"] if current["state"] == state else self._clock()
                self.state = {**published, "since": since, "generation": self.generation}
        if state == "available":
            self._backoff = BACKOFF_MIN_MS
        self._after_alarm(state)
        if changed:
            self._on_change()
        return changed

    def _schedule(self):
        if self._timer is not None:
            if self.state["state"] == "available":
                return  # after a false alarm
            self._glib.source_remove(self._timer)
        if self.state["state"] == "available":
            delay = AVAILABLE_RECHECK_MS
        else:
            delay = self._backoff
            self._backoff = min(BACKOFF_MAX_MS, self._backoff * 2)
        self._timer = self._glib.timeout_add(self._spread(delay), self._timed)
        if self.state["state"] == "available" and self._watch is None:
            self._seen = self._counters()
            self._watch = self._glib.timeout_add(WATCH_MS, self._watch_packets)

    def _timed(self):
        self._timer = None
        self.start("timer")
        return False
