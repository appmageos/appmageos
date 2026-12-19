#!/usr/bin/env python3
"""Studio parity capture: the preview player (the same page a viewer opens) seeked to given times, one PNG each.

Job JSON: {"url": "http://127.0.0.1:<port>/index.html", "width": W, "height": H, "times": [t...], "out": "<dir>",
"quality": "540p" | "1080p"}. The window is the format's size, the player's chrome hidden, its sound off; each time is
reached with the player's own seek (it settles: every layer on screen has its frame), then the page is snapshotted and
written as <out>/<index>.png. One JSON event per line on stdout: ready {view, quality}, frame {i, t, file, settled},
done, error {message}. Logs go to stderr as JSON.
"""
import json
import logging
import os
import shutil
import subprocess
import sys
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
gi.require_version("Gdk", "4.0")
gi.require_version("Gsk", "4.0")
gi.require_version("Graphene", "1.0")
from gi.repository import Gdk, Gio, GLib, Graphene, Gsk, Gtk, WebKit  # noqa: E402

LOAD_TIMEOUT_S = 120
GRIM = shutil.which("grim")
SEEK_TIMEOUT_S = 60
# Frames the compositor must present after the page has settled before the screen is grabbed. grim reads the output's
# last presented frame; grabbed right after the page's own animation frames it still showed the previous sample (test VM,
# 2026-12-11: every capture one seek late, the staged laptop where it was at the time before). One frame for WebKit's
# new picture to reach the window, one for the window's commit to be presented, one spare.
PRESENTED_FRAMES = 3


class JsonLogFormatter(logging.Formatter):
    def format(self, record):
        return json.dumps({"level": record.levelname.lower(), "component": "studio-parity-capture",
                           "message": record.getMessage(), "time": time.time()})


log = logging.getLogger("studio-parity-capture")
_handler = logging.StreamHandler(sys.stderr)
_handler.setFormatter(JsonLogFormatter())
log.addHandler(_handler)
log.setLevel(logging.INFO)


def emit(event, **fields):
    sys.stdout.write(json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


# The player loaded, at the asked quality, its chrome hidden and silent; answers the view's box in the page.
PREPARE = """
const until = Date.now() + timeoutMs;
while (!(window.studioPreview && window.studioPreview.manifest && window.studioPreviewPage)) {
  if (Date.now() > until) throw new Error("the preview player did not load");
  await new Promise(r => setTimeout(r, 100));
}
const engine = window.studioPreview;
engine.pause();
await window.studioPreviewPage.quality(quality).catch(() => {});
while (engine.qualityNote && engine.qualityNote()) {
  if (Date.now() > until) break;
  await new Promise(r => setTimeout(r, 250));
}
window.studioPreviewPage.autoHide(true);
window.studioPreviewPage.hideControls();
const style = document.createElement("style");
style.textContent = ".pc-bar, .pc-dock, .pc-strip, .pc-toast, .pc-pop, .pc-menu, .pc-head, .pc-flag, .sp-note { display: none !important; } body { cursor: none; }";
document.head.appendChild(style);
const view = engine.container.getBoundingClientRect();
return JSON.stringify({ view: { x: view.x, y: view.y, w: view.width, h: view.height }, quality: engine.quality ?? null, note: engine.qualityNote?.() ?? null });
"""

SEEK = """
const engine = window.studioPreview;
await engine.seek(t);
const settled = await engine.settled();
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
const box = engine.container.getBoundingClientRect();
const videos = [...document.querySelectorAll("video")].filter(v => v.isConnected && getComputedStyle(v).visibility !== "hidden" && getComputedStyle(v).display !== "none" && Number(getComputedStyle(v).opacity) > 0)
  .map(v => { const r = v.getBoundingClientRect();
    // the visible part of the element: clipped by every ancestor that hides its overflow (a zoomed camera's box, a
    // staged device's screen), else a zoomed take's box covers the whole frame and its backdrop
    let [L, T, R, B] = [r.left, r.top, r.right, r.bottom];
    for (let a = v.parentElement; a && a !== engine.container; a = a.parentElement) {
      if (getComputedStyle(a).overflow === "visible") continue;
      const c = a.getBoundingClientRect();
      L = Math.max(L, c.left); T = Math.max(T, c.top); R = Math.min(R, c.right); B = Math.min(B, c.bottom);
    }
    // the element's box in the view, as fractions (clipped to the view)
    const x0 = Math.max(0, (L - box.left) / box.width), y0 = Math.max(0, (T - box.top) / box.height);
    const x1 = Math.min(1, (R - box.left) / box.width), y1 = Math.min(1, (B - box.top) / box.height);
    return { ready: v.readyState, time: Math.round(v.currentTime * 1000) / 1000, error: v.error ? v.error.code : null, w: v.videoWidth, src: (v.currentSrc || "").split("/").pop(),
      rect: x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null }; });
return JSON.stringify({ t: engine.clock.time(), settled: settled !== false, videos });
"""


class PresentedFrames:
    """Calls `done` once the widget's frame clock has ticked `count` new frames. GTK ticks the clock on the
    compositor's frame callback, so each tick means the window's previous commit has been presented."""

    def __init__(self, widget, count, done):
        self.left = count
        self.done = done
        self.last = None
        widget.queue_draw()  # keep the clock ticking: an idle window gets no frames
        widget.add_tick_callback(self.tick)

    def tick(self, widget, clock):
        n = clock.get_frame_counter()
        if n == self.last:
            return GLib.SOURCE_CONTINUE
        self.last = n
        self.left -= 1
        if self.left > 0:
            widget.queue_draw()
            return GLib.SOURCE_CONTINUE
        GLib.idle_add(self.fire)
        return GLib.SOURCE_REMOVE

    def fire(self):
        self.done()
        return GLib.SOURCE_REMOVE


class Capture(Gtk.Application):
    def __init__(self, job):
        super().__init__(application_id="org.appmage.StudioParityCapture", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.job = job
        self.W, self.H = int(job["width"]), int(job["height"])
        self.times = [float(t) for t in job["times"]]
        self.i = 0
        self.view_box = None
        self.failed = None
        self.watchdog = None

    def do_activate(self):
        self.win = Gtk.Window(application=self, title="studio-parity-capture")
        self.win.set_default_size(self.W, self.H)
        self.win.set_decorated(False)
        settings = WebKit.Settings()
        settings.set_hardware_acceleration_policy(WebKit.HardwareAccelerationPolicy.ALWAYS)
        settings.set_media_playback_requires_user_gesture(False)
        self.view = WebKit.WebView(settings=settings)
        self.view.set_size_request(self.W, self.H)
        self.win.set_child(self.view)
        self.view.connect("load-changed", self.on_load)
        self.view.connect("load-failed", self.on_load_failed)
        self.win.fullscreen()
        self.win.present()
        self.arm(LOAD_TIMEOUT_S, "the page")
        self.view.load_uri(self.job["url"])

    def arm(self, seconds, what):
        if self.watchdog:
            GLib.source_remove(self.watchdog)
        self.watchdog = GLib.timeout_add_seconds(seconds, self.on_watchdog, what)

    def on_watchdog(self, what):
        self.watchdog = None
        self.fail(f"timed out waiting for {what}")
        return False

    def on_load_failed(self, _view, _event, uri, error):
        self.fail(f"cannot load {uri}: {error.message}")
        return True

    def call(self, body, args, done):
        self.view.call_async_javascript_function(body, -1, GLib.Variant("a{sv}", args), None, None, None, done)

    def on_load(self, _view, event):
        if event != WebKit.LoadEvent.FINISHED:
            return
        args = {"quality": GLib.Variant("s", self.job.get("quality", "540p")), "timeoutMs": GLib.Variant("d", LOAD_TIMEOUT_S * 1000 - 5000)}
        self.call(PREPARE, args, self.on_prepared)

    def on_prepared(self, view, res):
        try:
            info = json.loads(view.call_async_javascript_function_finish(res).to_string())
        except GLib.Error as err:
            self.fail(f"the preview player did not start: {err.message}")
            return
        self.view_box = info["view"]
        emit("ready", **info)
        self.next()

    def next(self):
        if self.failed:
            return
        if self.i >= len(self.times):
            emit("done", frames=self.i)
            self.quit()
            return
        self.arm(SEEK_TIMEOUT_S, f"the frame at {self.times[self.i]}s")
        self.call(SEEK, {"t": GLib.Variant("d", self.times[self.i])}, self.on_seeked)

    def on_seeked(self, view, res):
        try:
            info = json.loads(view.call_async_javascript_function_finish(res).to_string())
        except GLib.Error as err:
            self.fail(f"seek to {self.times[self.i]}s failed: {err.message}")
            return
        # The picture as the compositor shows it (grim, wlr-screencopy): WebKit's own snapshot leaves out a playing
        # video's hardware layer (the takes came out black on a test VM, 2026-12-11). Without grim, WebKit's snapshot.
        if GRIM:
            PresentedFrames(self.view, PRESENTED_FRAMES, lambda: self.grab(info))
            return
        self.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.NONE, None, self.on_snapshot, info)

    def grab(self, info):
        """The screen once the settled page has been presented (PresentedFrames), cropped to the view."""
        if self.failed:
            return
        file = os.path.join(self.job["out"], f"{self.i:04d}.png")
        try:
            subprocess.run([GRIM, "-t", "png", "-l", "0", file + ".full.png"], check=True, capture_output=True, timeout=30)
            b = self.view_box
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", file + ".full.png", "-vf",
                            f"crop={round(b['w'])}:{round(b['h'])}:{round(b['x'])}:{round(b['y'])},scale={self.W}:{self.H}", file],
                           check=True, capture_output=True, timeout=30)
            os.unlink(file + ".full.png")
        except (subprocess.SubprocessError, OSError) as err:
            self.fail(f"screen capture at {self.times[self.i]}s failed: {err}")
            return
        self.emit_frame(info, file, "compositor")

    def on_snapshot(self, view, res, info):
        try:
            texture = view.get_snapshot_finish(res)
            file = os.path.join(self.job["out"], f"{self.i:04d}.png")
            self.save(texture, file)
        except (GLib.Error, OSError, ValueError) as err:
            self.fail(f"snapshot at {self.times[self.i]}s failed: {err}")
            return
        self.emit_frame(info, file, "webkit")

    def emit_frame(self, info, file, source):
        emit("frame", i=self.i, t=self.times[self.i], at=info["t"], settled=info["settled"], videos=info.get("videos", []), file=file, source=source)
        self.i += 1
        self.next()

    def save(self, texture, file):
        """The view's box of the page, at the format's size, as PNG (HiDPI snapshots scaled down by GSK)."""
        tw, th = texture.get_width(), texture.get_height()
        pw, ph = self.win.get_width() or self.W, self.win.get_height() or self.H
        sx, sy = tw / pw, th / ph
        b = self.view_box
        snapshot = Gtk.Snapshot()
        # the view's box scaled to W x H: translate the box to the origin, then scale
        scale_x, scale_y = self.W / (b["w"] * sx), self.H / (b["h"] * sy)
        snapshot.scale(scale_x, scale_y)
        snapshot.translate(Graphene.Point().init(-b["x"] * sx, -b["y"] * sy))
        snapshot.append_scaled_texture(texture, Gsk.ScalingFilter.TRILINEAR, Graphene.Rect().init(0, 0, tw, th))
        node = snapshot.to_node()
        out = self.view.get_native().get_renderer().render_texture(node, Graphene.Rect().init(0, 0, self.W, self.H))
        out.save_to_png(file)

    def fail(self, message):
        if self.failed:
            return
        self.failed = message
        log.error(message)
        emit("error", message=message)
        self.quit()


def main():
    if len(sys.argv) != 2:
        log.error("usage: parity-capture.py <job.json>")
        return 2
    with open(sys.argv[1], encoding="utf-8") as fh:
        job = json.load(fh)
    app = Capture(job)
    app.run([])
    return 1 if app.failed else 0


if __name__ == "__main__":
    sys.exit(main())
