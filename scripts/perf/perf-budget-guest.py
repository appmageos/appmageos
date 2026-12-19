#!/usr/bin/env python3
"""TASK-659 speed budget: measure open times inside a running AppMageOS session.

Runs inside the guest (as root, through `just perf-budget`), driving the session only through
`os-cfg rpc call` and `os-cfg ui eval`. Each page records its own timings (core/OpenTiming.js);
this script triggers opens, reads those timings back and prints one JSON document on stdout.

- Shell surfaces (launcher, Quick Settings, notifications, the shortcut sheet, a context menu):
  from the server's open request to the first frame drawn with the surface shown.
- Apps, cold: from the launch request to the app's first frame after it is ready.
- Apps, warm (resident apps only): a hidden window shown again, from launch to its next frame.

It never closes a window it did not open: apps already open are reported as skipped.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time

SURFACES = [
    {"name": "launcher", "shortcut": "launcher", "component": "launcher"},
    {"name": "quick_settings", "shortcut": "quick_settings", "component": "quick"},
    {"name": "notifications", "shortcut": "notifications", "component": "calendar"},
    {"name": "shortcut_sheet", "shortcut": "shortcuts", "component": "shortcuts"},
    {"name": "context_menu", "component": "context_menu"},
]

DEFAULT_APPS = [
    "org.appmage.Files", "org.appmage.Settings", "org.appmage.TextEditor", "org.appmage.Calculator",
    "org.appmage.Media", "org.appmage.Browser", "org.appmage.Terminal", "org.appmage.Calendar",
    "org.appmage.Contacts", "org.appmage.Photos", "org.appmage.Mail", "org.appmage.Agent",
]

READ_TIMINGS = "return (window.__osOpenTimings || []).slice(-40);"


def run(cmd, timeout=40):
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def parse_json(text):
    text = text.strip()
    start = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
    if start < 0:
        # A scalar result (an eval returning true, a number or a string) is the last line.
        last = text.splitlines()[-1].strip() if text else ""
        try:
            return json.loads(last)
        except ValueError:
            raise ValueError(f"no JSON in: {text[:200]}") from None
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

    def open_apps(self):
        return {w.get("appId") for w in (self.rpc("DesktopWindowRpc.listWindows") or []) if w.get("appId")}


def find_timing(entries, **match):
    for entry in reversed(entries or []):
        if all(entry.get(k) == v for k, v in match.items()):
            return entry
    return None


def wait_for(predicate, timeout, interval=0.25):
    end = time.time() + timeout
    while time.time() < end:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return None


def measure_surface(session, spec):
    if spec.get("shortcut"):
        opened = session.rpc("DesktopWindowRpc.triggerShortcut", {"action": spec["shortcut"]})
    else:
        opened = session.rpc("DesktopWindowRpc.openTransientSurface", {
            "component": spec["component"], "anchor": {"x": 240, "y": 240, "width": 0, "height": 0},
            "placement": "bottom-start",
            "props": {"items": [{"label": "Open"}, {"label": "Rename"}, {"type": "separator"}, {"label": "Properties"}]},
        })
    request_id = (opened or {}).get("requestId")
    try:
        entry = wait_for(lambda: find_timing(session.eval("shell:system_overlay", READ_TIMINGS), kind="surface", requestId=request_id) if request_id else None, 6, 0.4)
        if not entry:
            return {"name": spec["name"], "ok": False, "error": "no timing recorded", "opened": opened}
        if entry.get("box") and "shiftPx" not in entry:
            time.sleep(0.8)  # the page records how far the surface moved 700 ms after its first frame
            entry = find_timing(session.eval("shell:system_overlay", READ_TIMINGS), kind="surface", requestId=request_id) or entry
        return {"name": spec["name"], "ok": True, "ms": entry["ms"], "deliverMs": entry["receivedAt"] - entry["requestedAt"],
                "drawMs": entry["paintedAt"] - entry["receivedAt"], "shiftPx": entry.get("shiftPx")}
    finally:
        try:
            session.rpc("DesktopWindowRpc.dismissTransientSurface", {"lane": "interactive", "reason": "perf-budget"})
        except Exception:  # noqa: BLE001 -- already closed is fine
            pass
        time.sleep(0.6)


def app_surface(session, app_id):
    for surface in session.surfaces():
        if surface.get("appId") == app_id and str(surface.get("surface", "")).startswith("app:"):
            return surface
    return None


def measure_app(session, app_id, resident):
    out = {"app": app_id}
    launched = session.rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id})
    launched_at = (launched or {}).get("launchedAt")
    if not launched_at:
        return {**out, "ok": False, "error": "launch result has no launchedAt (server not updated?)"}
    surface = wait_for(lambda: (lambda s: s if s and s.get("readinessPhase") == "ready" else None)(app_surface(session, app_id)), 20, 0.4)
    if not surface:
        return {**out, "ok": False, "error": "app never became ready"}
    read = session.eval(surface["surface"], "return { t: (window.__osOpenTimings || []).slice(-40), m: window.__bootMarks || [] };")
    entries = read.get("t") or []
    page = find_timing(entries, kind="page")
    if not page:
        return {**out, "ok": False, "error": "no page timing"}
    show = find_timing(entries, kind="show")
    out.update({
        "ok": True, "surface": surface["surface"],
        # A page loaded before this launch (a prewarmed resident window) is warm, not cold.
        "prewarmed": page["navStart"] < launched_at,
        "coldMs": page["paintedAt"] - launched_at if page["navStart"] >= launched_at else None,
        "serverMs": (launched or {}).get("serverMs"),
        "toNavigationMs": page["navStart"] - launched_at if page["navStart"] >= launched_at else None,
        "loadMs": page["readyAt"] - page["navStart"],
        "firstPaintMs": (page["firstPaintAt"] - launched_at) if page.get("firstPaintAt") and page["navStart"] >= launched_at else None,
        "warmMs": (show["paintedAt"] - launched_at) if show and show["shownAt"] >= launched_at else None,
        # The page's own phase marks (index.html's __bootMarks: [name, ms since navigation]).
        "marks": {name: ms for name, ms in (read.get("m") or [])[:80] if isinstance(name, str)},
    })
    if resident:
        # The close button hides a resident window (its page's close request); launching again
        # shows it: the warm path.
        session.eval(surface["surface"], "await window.__appRequestClose?.(); return true;")
        time.sleep(1.5)
        again = session.rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id})
        time.sleep(1.5)
        current = app_surface(session, app_id)
        entries = session.eval(current["surface"], READ_TIMINGS) if current else []
        show = find_timing(entries, kind="show")
        if show and again and show["shownAt"] >= again.get("launchedAt", 0):
            out["warmMs"] = show["paintedAt"] - again["launchedAt"]
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uid", default="1000")
    parser.add_argument("--apps", default=",".join(DEFAULT_APPS))
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--skip-apps", action="store_true")
    parser.add_argument("--skip-surfaces", action="store_true")
    args = parser.parse_args()
    session = Session(args.uid)
    load = os.getloadavg()
    result = {"at": int(time.time() * 1000), "uid": args.uid, "cpus": os.cpu_count(), "load": [round(x, 2) for x in load], "surfaces": [], "apps": []}

    if not args.skip_surfaces:
        for _ in range(args.rounds + 1):  # the first round warms each surface's component
            for spec in SURFACES:
                try:
                    result["surfaces"].append(measure_surface(session, spec))
                except Exception as error:  # noqa: BLE001 -- one failure must not hide the rest
                    result["surfaces"].append({"name": spec["name"], "ok": False, "error": str(error)[:300]})

    if not args.skip_apps:
        registered = {a.get("id"): a for a in (session.rpc("DesktopAppRegistryRpc.getRegisteredApps") or []) if isinstance(a, dict)}
        for app_id in [a for a in args.apps.split(",") if a]:
            app = registered.get(app_id)
            if not app:
                result["apps"].append({"app": app_id, "ok": False, "skipped": "not installed"})
                continue
            # The registry gives the manifest's launch.window as "window" (launch.window in the manifest).
            resident = bool((app.get("window") or (app.get("launch") or {}).get("window") or {}).get("resident"))
            for _ in range(args.rounds):
                try:
                    already_open = app_id in session.open_apps()
                except Exception as error:  # noqa: BLE001 -- a slow session must not lose the results so far
                    result["apps"].append({"app": app_id, "ok": False, "error": f"window list: {str(error)[:200]}"})
                    break
                if already_open:
                    result["apps"].append({"app": app_id, "ok": False, "skipped": "already open (never closes a window it did not open)"})
                    break
                try:
                    result["apps"].append(measure_app(session, app_id, resident))
                except Exception as error:  # noqa: BLE001
                    result["apps"].append({"app": app_id, "ok": False, "error": str(error)[:300]})
                finally:
                    try:
                        if resident:
                            # Hide, as its close button does: a resident app stays warm.
                            current = app_surface(session, app_id)
                            if current:
                                session.eval(current["surface"], "await window.__appRequestClose?.(); return true;")
                        else:
                            session.rpc("DesktopWindowRpc.windowAction", {"app": app_id, "action": "close"})
                    except Exception:  # noqa: BLE001 -- not open is fine
                        pass
                    time.sleep(2.0)
                if resident:
                    break  # one round: the hidden window is reused, a second round would only time showing it again
    if not args.skip_apps:
        try:  # leave resident apps warm, as after login
            session.rpc("DesktopAppRegistryRpc.prewarmResidentApps", {})
        except Exception:  # noqa: BLE001
            pass
    json.dump(result, sys.stdout)
    print()


if __name__ == "__main__":
    main()
