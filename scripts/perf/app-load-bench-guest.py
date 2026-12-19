#!/usr/bin/env python3
"""APP-BUNDLES: app start-up benchmark, cold and warm, with the page's own request counts.

Runs inside the guest as root (through `just app-load-bench`), driving the session only through
`os-cfg rpc call` and `os-cfg ui eval`, like scripts/perf/perf-budget-guest.py.

- cold: the app is not running; DesktopAppRegistryRpc.launchApp opens it in a new window. Times are
  from the launch request (launchMs) and from navigation start (loadMs) to the first frame drawn
  after the page is ready (core/OpenTiming.js "page" entry). Caches as normal.
- warm: the open app's page is reloaded in the same window, so its web process's memory cache
  already holds every module; loadMs from navigation start to that frame.

--prebuilt on|off sets localStorage "appmage.prebuiltClient" (the APP-BUNDLES prototype flag,
src/client/index.html) on the app origin before measuring; "off" removes it. --dump-urls adds the
module URLs each page loaded, the input of scripts/perf/app-bundle-build.mjs.
It only closes windows of the apps it measures, and only ones it opened.
"""
import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time

APPS = {
    "org.appmage.Settings": "/settings",
    "org.appmage.Files": "/files",
    "org.appmage.Mail": "/mail",
    "org.appmage.Agent": "/agent",
}

READ_PAGE = r"""
const timings = window.__osOpenTimings || [];
const page = [...timings].reverse().find(e => e.kind === "page") || null;
const resources = performance.getEntriesByType("resource");
const isModule = e => { try { const p = new URL(e.name).pathname; return /\.m?js$/.test(p) || p.startsWith("/app-sdk/"); } catch (_) { return false; } };
const js = resources.filter(isModule);
const firstParty = js.filter(e => { try { return new URL(e.name).origin === location.origin; } catch (_) { return false; } });
const nav = performance.getEntriesByType("navigation")[0];
return {
  page, path: location.pathname,
  marks: Object.fromEntries((window.__bootMarks || []).filter(([n]) => /^(html-init|prebuilt|appclient-start|first-paint)/.test(n))),
  requests: resources.length, moduleRequests: js.length,
  moduleKB: Math.round(js.reduce((a, e) => a + (e.transferSize || 0), 0) / 1024),
  moduleDecodedKB: Math.round(js.reduce((a, e) => a + (e.decodedBodySize || 0), 0) / 1024),
  protocol: nav ? nav.nextHopProtocol : null,
  urls: DUMP ? [...new Set(firstParty.map(e => new URL(e.name).pathname))] : undefined,
};
"""


def run(cmd, timeout=40):
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def parse_json(text):
    text = text.strip()
    start = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
    if start < 0:
        last = text.splitlines()[-1].strip() if text else ""
        return json.loads(last)
    return json.loads(text[start:])


class Session:
    def __init__(self, uid):
        self.uid = str(uid)

    def rpc(self, method, params=None, timeout=30):
        cmd = ["os-cfg", "rpc", "call", method]
        if params is not None:
            cmd.append(json.dumps(params))
        cmd += ["--uid", self.uid, "--timeout", str(timeout * 1000)]
        code, out, err = run(cmd, timeout=timeout + 10)
        if code != 0:
            raise RuntimeError(f"{method}: {(err or out).strip()[:300]}")
        return parse_json(out) if out.strip() else None

    def eval(self, surface, code, timeout=20):
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as handle:
            handle.write(code)
            path = handle.name
        try:
            rc, out, err = run(["os-cfg", "ui", "eval", path, "--surface", surface, "--uid", self.uid], timeout=timeout)
            if rc != 0:
                raise RuntimeError(f"eval {surface}: {(err or out).strip()[:300]}")
            return parse_json(out)
        finally:
            os.unlink(path)

    def surfaces(self):
        rc, out, _ = run(["os-cfg", "ui", "surfaces", "--uid", self.uid], timeout=30)
        return parse_json(out) if rc == 0 else []

    def app_surface(self, app_id):
        for surface in self.surfaces():
            if surface.get("appId") == app_id and str(surface.get("surface", "")).startswith("app:"):
                return surface
        return None

    def open_apps(self):
        return {w.get("appId") for w in (self.rpc("DesktopWindowRpc.listWindows") or []) if w.get("appId")}


def wait_for(predicate, timeout, interval=0.25):
    end = time.time() + timeout
    while time.time() < end:
        try:
            value = predicate()
        except Exception:  # noqa: BLE001 -- a surface mid-navigation refuses eval for a moment
            value = None
        if value:
            return value
        time.sleep(interval)
    return None


def read_page(session, surface, dump):
    return session.eval(surface, READ_PAGE.replace("DUMP", "true" if dump else "false"))


def close_app(session, app_id):
    session.rpc("DesktopWindowRpc.windowAction", {"app": app_id, "action": "close"})
    return wait_for(lambda: app_id not in session.open_apps(), 10, 0.5)


def cold_run(session, app_id, dump, settle):
    launched = session.rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id})
    launched_at = (launched or {}).get("launchedAt")
    if not launched_at:
        return {"ok": False, "error": "launch result has no launchedAt"}

    def ready_page():
        surface = session.app_surface(app_id)
        if not surface or surface.get("readinessPhase") != "ready":
            return None
        read = read_page(session, surface["surface"], dump)
        return read if read.get("page") else None
    read = wait_for(ready_page, 25, 0.3)
    if not read:
        return {"ok": False, "error": "app never became ready"}
    page = read.pop("page")
    if page["navStart"] < launched_at:
        return {"ok": False, "error": "page was already loaded (resident/prewarmed window)", **read}
    return {"ok": True, "launchMs": page["paintedAt"] - launched_at, "loadMs": page["paintedAt"] - page["navStart"],
            "toNavigationMs": page["navStart"] - launched_at, **read}


def warm_run(session, app_id, dump):
    surface = session.app_surface(app_id)
    if not surface:
        return {"ok": False, "error": "app not open"}
    before = int(time.time() * 1000)
    session.eval(surface["surface"], "setTimeout(() => location.reload(), 50); return true;")

    def reloaded():
        current = session.app_surface(app_id)
        if not current or current.get("readinessPhase") != "ready":
            return None
        read = read_page(session, current["surface"], dump)
        page = read.get("page")
        return read if page and page["navStart"] >= before else None
    read = wait_for(reloaded, 25, 0.3)
    if not read:
        return {"ok": False, "error": "reload never became ready"}
    page = read.pop("page")
    return {"ok": True, "loadMs": page["paintedAt"] - page["navStart"], **read}


def set_flag(session, app_id, on):
    """localStorage is per origin: set it from the app's own page (the app origin)."""
    surface = session.app_surface(app_id)
    if not surface:
        session.rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id})
        surface = wait_for(lambda: session.app_surface(app_id), 20, 0.5)
    code = ('localStorage.setItem("appmage.prebuiltClient", "1");' if on else 'localStorage.removeItem("appmage.prebuiltClient");')
    return session.eval(surface["surface"], code + ' return { origin: location.origin, flag: localStorage.getItem("appmage.prebuiltClient") };')


def median(values):
    values = [v for v in values if isinstance(v, (int, float))]
    return round(statistics.median(values)) if values else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uid", default="1000")
    parser.add_argument("--apps", default=",".join(APPS))
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--prebuilt", choices=["on", "off", "keep"], default="keep")
    parser.add_argument("--dump-urls", action="store_true")
    parser.add_argument("--settle", type=float, default=6.0, help="seconds after a close, so the shell's spare view is ready again")
    args = parser.parse_args()
    session = Session(args.uid)
    result = {"at": int(time.time() * 1000), "uid": args.uid, "cpus": os.cpu_count(), "load": [round(x, 2) for x in os.getloadavg()],
              "prebuilt": args.prebuilt, "apps": {}}
    apps = [a for a in args.apps.split(",") if a]
    already = session.open_apps()
    for app_id in apps:
        entry = {"cold": [], "warm": [], "flag": None}
        result["apps"][app_id] = entry
        if app_id in already and app_id != "org.appmage.Agent":
            entry["skipped"] = "already open (never closes a window it did not open)"
            continue
        try:
            if args.prebuilt != "keep":
                entry["flag"] = set_flag(session, app_id, args.prebuilt == "on")
            for _ in range(args.runs):
                if app_id in session.open_apps() and not close_app(session, app_id):
                    entry["cold"].append({"ok": False, "error": "could not close the app"})
                    break
                time.sleep(args.settle)
                entry["cold"].append(cold_run(session, app_id, args.dump_urls, args.settle))
            if app_id not in session.open_apps():
                session.rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id})
                wait_for(lambda: (session.app_surface(app_id) or {}).get("readinessPhase") == "ready", 20, 0.5)
            for _ in range(args.runs):
                time.sleep(1.5)
                entry["warm"].append(warm_run(session, app_id, args.dump_urls))
        except Exception as error:  # noqa: BLE001 -- one app's failure must not hide the others
            entry["error"] = str(error)[:300]
        finally:
            try:
                if app_id not in already:
                    close_app(session, app_id)
            except Exception:  # noqa: BLE001
                pass
        ok_cold = [r for r in entry["cold"] if r.get("ok")]
        ok_warm = [r for r in entry["warm"] if r.get("ok")]
        entry["summary"] = {
            "coldN": len(ok_cold), "coldLaunchMs": median([r["launchMs"] for r in ok_cold]), "coldLoadMs": median([r["loadMs"] for r in ok_cold]),
            "coldModuleRequests": median([r["moduleRequests"] for r in ok_cold]), "coldRequests": median([r["requests"] for r in ok_cold]),
            "warmN": len(ok_warm), "warmLoadMs": median([r["loadMs"] for r in ok_warm]),
            "warmModuleRequests": median([r["moduleRequests"] for r in ok_warm]), "warmRequests": median([r["requests"] for r in ok_warm]),
        }
    try:
        session.rpc("DesktopAppRegistryRpc.prewarmResidentApps", {})
    except Exception:  # noqa: BLE001
        pass
    json.dump(result, sys.stdout)
    print()


if __name__ == "__main__":
    main()
