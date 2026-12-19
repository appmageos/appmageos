#!/usr/bin/env python3
"""Creation run check renderer.

Loads each page of a creation (a widget, a panel applet, an app's page) in WebKitGTK 6 on a
private headless Wayland display (CreationRender.js starts one, so nothing reaches the person's
desktop), lets it run for a moment, then reports what it did and saves a PNG of it:

  - errors: uncaught exceptions, unhandled rejections and console.error calls;
  - text / elements / canvases / box: whether it drew anything at all;
  - frames: requestAnimationFrame callbacks that ran (an animated page keeps drawing).

usage: creation-render.py <job.json>
job: {"pages":[{"id":..,"html":path,"width":W,"height":H,"out":png path,"settleMs":N}]}
Protocol: one JSON object per line on stdout ({"event": "page"|"done"|"error", ...}).
"""
import json
import os
import sys

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
from gi.repository import Gio, GLib, Gtk, WebKit  # noqa: E402

PAGE_TIMEOUT_S = 15

# Runs before the page's own scripts: records what goes wrong and counts animation frames.
CAPTURE_JS = """
(() => {
  const errors = [];
  window.__creationErrors = errors;
  window.__creationFrames = 0;
  const note = (text) => { if (errors.length < 20) errors.push(String(text).slice(0, 300)); };
  addEventListener("error", (e) => note(e.message ? `${e.message} (line ${e.lineno || "?"})` : "a resource failed to load"), true);
  addEventListener("unhandledrejection", (e) => note(`unhandled promise rejection: ${e.reason && e.reason.message || e.reason}`));
  const original = console.error.bind(console);
  console.error = (...args) => { note(args.map(String).join(" ")); original(...args); };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => { window.__creationFrames += 1; cb(t); });
})();
"""

PROBE_JS = """(() => {
const body = document.body;
const box = body ? body.getBoundingClientRect() : { width: 0, height: 0 };
let visible = 0;
for (const el of body ? body.querySelectorAll("*") : []) {
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  if (r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) !== 0) visible += 1;
}
return JSON.stringify({
  errors: window.__creationErrors || [],
  frames: window.__creationFrames || 0,
  text: (body ? body.innerText : "").trim().length,
  elements: visible,
  canvases: document.querySelectorAll("canvas").length,
  box: [Math.round(box.width), Math.round(box.height)],
});
})()"""


def emit(event, **fields):
    sys.stdout.write(json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


class Renderer(Gtk.Application):
    def __init__(self, job):
        super().__init__(application_id="org.appmage.CreationRender", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.pages = job["pages"]
        self.index = -1
        self.watchdog = None
        self.view = None
        self.win = None

    def do_activate(self):
        self.next_page()

    def arm(self):
        if self.watchdog:
            GLib.source_remove(self.watchdog)
        self.watchdog = GLib.timeout_add_seconds(PAGE_TIMEOUT_S, self.on_timeout)

    def on_timeout(self):
        self.watchdog = None
        page = self.pages[self.index]
        emit("page", id=page["id"], ok=False, error=f"did not finish loading within {PAGE_TIMEOUT_S} s")
        GLib.idle_add(self.next_page)
        return False

    def next_page(self):
        if self.win:
            self.win.destroy()
            self.win = None
        self.index += 1
        if self.index >= len(self.pages):
            emit("done")
            self.quit()
            return False
        page = self.pages[self.index]
        width, height = int(page.get("width", 400)), int(page.get("height", 300))
        manager = WebKit.UserContentManager()
        manager.add_script(WebKit.UserScript.new(CAPTURE_JS, WebKit.UserContentInjectedFrames.TOP_FRAME,
                                                 WebKit.UserScriptInjectionTime.START, None, None))
        settings = WebKit.Settings()
        settings.set_enable_webgl(True)
        settings.set_allow_file_access_from_file_urls(False)
        # A private session: nothing the page stores outlives the check.
        self.view = WebKit.WebView(user_content_manager=manager, settings=settings,
                                   network_session=WebKit.NetworkSession.new_ephemeral())
        self.view.set_size_request(width, height)
        self.win = Gtk.Window(application=self, title="creation-render")
        self.win.set_default_size(width, height)
        self.win.set_decorated(False)
        self.win.set_child(self.view)
        self.view.connect("load-changed", self.on_load)
        self.view.connect("load-failed", self.on_load_failed)
        self.win.present()
        self.arm()
        self.view.load_uri(GLib.filename_to_uri(os.path.abspath(page["html"]), None))
        return False

    def on_load_failed(self, _view, _event, uri, error):
        page = self.pages[self.index]
        emit("page", id=page["id"], ok=False, error=f"cannot load {uri}: {error.message}")
        GLib.idle_add(self.next_page)
        return True

    def on_load(self, _view, event):
        if event == WebKit.LoadEvent.FINISHED:
            GLib.timeout_add(int(self.pages[self.index].get("settleMs", 900)), self.probe)

    def probe(self):
        self.view.evaluate_javascript(PROBE_JS, -1, None, None, None, self.on_probe)
        return False

    def on_probe(self, view, res):
        page = self.pages[self.index]
        try:
            value = view.evaluate_javascript_finish(res)
            metrics = json.loads(value.to_string())
        except Exception as err:  # noqa: BLE001 -- reported, never raised
            emit("page", id=page["id"], ok=False, error=f"could not read the page: {err}")
            GLib.idle_add(self.next_page)
            return
        view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.NONE, None, self.on_snapshot, metrics)

    def on_snapshot(self, view, res, metrics):
        page = self.pages[self.index]
        shot = None
        try:
            texture = view.get_snapshot_finish(res)
            texture.save_to_png(page["out"])
            shot = page["out"]
        except Exception as err:  # noqa: BLE001
            metrics.setdefault("errors", []).append(f"snapshot failed: {err}")
        if self.watchdog:
            GLib.source_remove(self.watchdog)
            self.watchdog = None
        emit("page", id=page["id"], ok=True, screenshot=shot, **metrics)
        GLib.idle_add(self.next_page)


def main():
    if len(sys.argv) != 2:
        emit("error", message="usage: creation-render.py <job.json>")
        sys.exit(2)
    with open(sys.argv[1], encoding="utf-8") as fh:
        job = json.load(fh)
    Renderer(job).run([])


if __name__ == "__main__":
    main()
