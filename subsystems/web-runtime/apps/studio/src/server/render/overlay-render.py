#!/usr/bin/env python3
"""Studio overlay renderer (spec §8.1).

Renders seekable HTML compositions to lossless RGBA video with WebKitGTK 6. A job is a list of pieces: a frame range
[from, to) of one overlay page. For every frame it sets the page to t (window.__studioFrame, the composition
runtime); a frame whose picture cannot have changed since the previous one (the runtime's still test: same animation
state, no net DOM change, nothing that draws on its own clock) is held, not snapshotted. Every other frame is
snapshotted with a transparent background and piped to ffmpeg (FFV1, bgra). The output holds only the frames that
were drawn ("written"); the piece event lists each written frame's index, so the caller lays them on the timeline
(OverlayPass.js). Held frames are checked by pixels: the first of every held run and every VERIFY_EVERY-th one is
also painted and compared byte for byte with the held picture; a difference renders the piece again with every frame
drawn. The bounding box of everything drawn (any non-zero byte) is reported, so the caller crops the overlay to it.

Run it on a private headless Wayland display (StudioService starts one), so no window ever appears on the user's
desktop. Several of these processes run at once on one display (one page each).

usage: overlay-render.py <job.json>
job: {"width":W,"height":H,"fps":F,"pieces":[{"id":..,"html":path,"from":0,"to":N,"frames":N,"out":path,"hold":true}]}
(`frames` is the item's whole length, for the layout check at 70 %; `items` without from/to is accepted as whole pieces.)

Protocol: one JSON object per line on stdout ({"event": "progress"|"piece"|"layout"|"warning"|"done"|"error", ...}).
Diagnostics go to stderr as structured JSON log records.
"""
import json
import logging
import os
import subprocess
import sys
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
gi.require_version("Gdk", "4.0")
from gi.repository import Gdk, Gio, GLib, Gtk, WebKit  # noqa: E402


class JsonLogFormatter(logging.Formatter):
    def format(self, record):
        return json.dumps({"level": record.levelname.lower(), "component": "studio-overlay-render",
                           "message": record.getMessage(), "time": time.time()})


log = logging.getLogger("studio-overlay-render")
_handler = logging.StreamHandler(sys.stderr)
_handler.setFormatter(JsonLogFormatter())
log.addHandler(_handler)
log.setLevel(logging.INFO)


def emit(event, **fields):
    sys.stdout.write(json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


PAGE_TIMEOUT_S = 60
# Visible text whose box extends past the frame (clipped words, overflowing titles).
LAYOUT_CHECK_JS = """
const W = innerWidth, H = innerHeight, out = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
for (let n = walker.nextNode(); n && out.length < 10; n = walker.nextNode()) {
  const text = n.textContent.trim();
  if (!text || !n.parentElement) continue;
  const style = getComputedStyle(n.parentElement);
  if (style.visibility === "hidden" || Number(style.opacity) === 0) continue;
  const range = document.createRange(); range.selectNodeContents(n);
  const b = range.getBoundingClientRect();
  if (!b.width || !b.height) continue;
  if (b.left < -1 || b.top < -1 || b.right > W + 1 || b.bottom > H + 1) {
    out.push({ text: text.slice(0, 60), box: [b.left, b.top, b.right, b.bottom].map(Math.round), frame: [W, H] });
  }
}
return JSON.stringify(out);
"""
FRAME_TIMEOUT_S = 30
# A held frame is checked against a painted one at the start of each held run and every this many held frames.
VERIFY_EVERY = 30


def content_box(buf, width, height):
    """[x0, y0, x1, y1] (inclusive) of every pixel with a non-zero byte in an RGBA frame, or None when all are zero."""
    row = width * 4
    view = memoryview(buf)
    zero = bytes(row)
    rows = [y for y in range(height) if view[y * row:(y + 1) * row] != zero]
    if not rows:
        return None
    acc = 0
    for y in range(rows[0], rows[-1] + 1):
        acc |= int.from_bytes(view[y * row:(y + 1) * row], "little")
    low = ((acc & -acc).bit_length() - 1) // 8 // 4
    high = (acc.bit_length() - 1) // 8 // 4
    return [low, rows[0], high, rows[-1]]


def union(a, b):
    if a is None:
        return b
    if b is None:
        return a
    return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]


class Renderer(Gtk.Application):
    def __init__(self, job):
        super().__init__(application_id="org.appmage.StudioOverlayRender", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.job = job
        self.W, self.H, self.fps = int(job["width"]), int(job["height"]), float(job["fps"])
        pieces = job.get("pieces")
        if pieces is None:
            pieces = [{**i, "from": 0, "to": int(i["frames"])} for i in job["items"]]
        self.pieces = pieces
        self.index = -1
        self.frame = 0
        self.encoder = None
        self.failed = None
        self.watchdog = None
        self.t0 = time.monotonic()
        self.total_frames = sum(int(p["to"]) - int(p["from"]) for p in self.pieces)
        self.done_frames = 0
        # wall time per stage of the current piece (seconds): load, seek (the page sets the frame and paints it),
        # snapshot, download (GPU texture to bytes), box (the drawn area), verify (held-frame checks), write (pipe to
        # the encoder), encode (the encoder finishing after the last frame)
        self.stages = {}
        self.piece_t0 = 0.0
        self.mark = 0.0

    def do_activate(self):
        self.win = Gtk.Window(application=self, title="studio-overlay-render")
        self.win.set_default_size(self.W, self.H)
        self.win.set_decorated(False)
        settings = WebKit.Settings()
        settings.set_hardware_acceleration_policy(WebKit.HardwareAccelerationPolicy.ALWAYS)
        settings.set_enable_webgl(True)
        settings.set_allow_file_access_from_file_urls(True)
        self.view = WebKit.WebView(settings=settings)
        transparent = Gdk.RGBA()
        transparent.parse("rgba(0,0,0,0)")
        self.view.set_background_color(transparent)
        self.view.set_size_request(self.W, self.H)
        self.win.set_child(self.view)
        self.view.connect("load-changed", self.on_load)
        self.view.connect("load-failed", self.on_load_failed)
        self.win.present()
        self.next_piece()

    # ── piece lifecycle ──
    def arm_watchdog(self, seconds, what):
        if self.watchdog:
            GLib.source_remove(self.watchdog)
        self.watchdog = GLib.timeout_add_seconds(seconds, self.on_watchdog, what)

    def on_watchdog(self, what):
        self.watchdog = None
        self.fail(f"timed out waiting for {what}")
        return False

    def lap(self, stage):
        now = time.monotonic()
        self.stages[stage] = self.stages.get(stage, 0.0) + (now - self.mark)
        self.mark = now

    def next_piece(self, again=False):
        if not again:
            self.close_encoder()
            if self.failed:
                return
            self.index += 1
            if self.index >= len(self.pieces):
                emit("done", frames=self.done_frames, elapsedS=round(time.monotonic() - self.t0, 2))
                self.quit()
                return
        piece = self.pieces[self.index]
        self.hold = bool(piece.get("hold", True)) and not again
        self.frame = int(piece["from"])
        self.written = []       # frame index of every written frame
        self.box = None
        self.last_key = None
        self.last_pixels = None
        self.held = 0           # frames held in the current run
        self.held_total = 0
        self.verified = 0
        self.refused = again    # a held frame failed its check: this piece is drawn frame by frame
        self.stages = {k: 0.0 for k in ("load", "seek", "snapshot", "download", "box", "verify", "write", "encode")}
        self.piece_t0 = self.mark = time.monotonic()
        out = piece["out"]
        tmp = out + ".partial.mkv"
        self.encoder = subprocess.Popen(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba",
             "-s", f"{self.W}x{self.H}", "-r", str(self.fps), "-i", "-",
             "-c:v", "ffv1", "-level", "3", "-slices", "4", "-pix_fmt", "bgra", tmp],
            stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        self.encoder_tmp, self.encoder_out = tmp, out
        self.arm_watchdog(PAGE_TIMEOUT_S, f"page {piece['id']}")
        self.view.load_uri(GLib.filename_to_uri(os.path.abspath(piece["html"]), None))

    def on_load_failed(self, _view, _event, uri, error):
        self.fail(f"cannot load {uri}: {error.message}")
        return True

    def on_load(self, _view, event):
        if event == WebKit.LoadEvent.FINISHED and not self.failed:
            # Let fonts settle before the first seek.
            self.view.evaluate_javascript("document.fonts ? document.fonts.ready.then(() => true) : true", -1, None, None, None, None, None)
            GLib.timeout_add(150, self.seek_next)

    def seek_next(self):
        if self.failed:
            return False
        piece = self.pieces[self.index]
        if self.frame >= int(piece["to"]):
            self.finish_piece()
            return False
        t = self.frame / self.fps
        self.lap("load" if self.frame == int(piece["from"]) else "write")
        self.arm_watchdog(FRAME_TIMEOUT_S, f"frame {self.frame} of {piece['id']}")
        last = self.last_key if self.hold else None
        args = GLib.Variant("a{sv}", {"t": GLib.Variant("d", t), "last": GLib.Variant("s", last if last is not None else "")})
        script = ("if (!window.__studioFrame) { await window.__seek(t); return JSON.stringify({ key: null, still: false }); }"
                  " return await window.__studioFrame(t, last || null);")
        self.view.call_async_javascript_function(script, -1, args, None, None, None, self.on_seeked, t)
        return False

    def on_seeked(self, view, res, t):
        try:
            value = view.call_async_javascript_function_finish(res)
            state = json.loads(value.to_string())
        except (GLib.Error, ValueError) as err:
            self.fail(f"seek {t:.3f}s failed: {err}")
            return
        self.lap("seek")
        piece = self.pieces[self.index]
        self.last_key = state.get("key")
        if state.get("still") and self.last_pixels is not None:
            self.held += 1
            self.held_total += 1
            if self.held == 1 or self.held % VERIFY_EVERY == 0:
                # check this held frame against a painted one
                view.call_async_javascript_function("return await window.__studioPaint();", -1, None, None, None, None, self.on_paint_check, t)
                return
            self.advance(t, wrote=False)
            return
        self.held = 0
        # Once per item, when entrance animations have settled (70% through),
        # report text that lies outside the frame: a fact for the agent, not a failure.
        if self.frame == max(0, int(int(piece["frames"]) * 0.7)):
            view.call_async_javascript_function(LAYOUT_CHECK_JS, -1, None, None, None, None, self.on_layout, t)
            return
        self.snapshot(t)

    def on_paint_check(self, view, res, t):
        try:
            view.call_async_javascript_function_finish(res)
        except GLib.Error as err:
            self.fail(f"paint {t:.3f}s failed: {err.message}")
            return
        self.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.TRANSPARENT_BACKGROUND, None, self.on_check_snapshot, t)

    def on_check_snapshot(self, view, res, t):
        try:
            pixels = self.rgba(view.get_snapshot_finish(res))
        except (GLib.Error, ValueError) as err:
            self.fail(f"check snapshot {t:.3f}s failed: {err}")
            return
        self.verified += 1
        same = pixels == self.last_pixels
        self.lap("verify")
        if not same:
            piece = self.pieces[self.index]
            log.warning("held frame %d of %s differs from its painted picture; drawing every frame", self.frame, piece["id"])
            emit("warning", id=piece["id"], at=round(t, 3), message="a held frame differed from its painted picture; the overlay was drawn frame by frame")
            self.restart_piece()
            return
        self.advance(t, wrote=False)

    def restart_piece(self):
        enc, self.encoder = self.encoder, None
        try:
            enc.kill()
            enc.wait()
        except OSError:
            pass
        piece = self.pieces[self.index]
        self.done_frames -= self.frame - int(piece["from"])
        self.next_piece(again=True)

    def on_layout(self, view, res, t):
        try:
            value = view.call_async_javascript_function_finish(res)
            overflow = json.loads(value.to_string()) if value is not None else []
            if overflow:
                emit("layout", id=self.pieces[self.index]["id"], at=round(t, 3), overflow=overflow)
        except (GLib.Error, ValueError) as err:
            log.warning("layout check failed: %s", err)
        self.snapshot(t)

    def snapshot(self, t):
        self.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.TRANSPARENT_BACKGROUND, None, self.on_snapshot, t)

    def on_snapshot(self, view, res, t):
        try:
            texture = view.get_snapshot_finish(res)
            self.lap("snapshot")
            pixels = self.rgba(texture)
            self.lap("download")
            same = pixels == self.last_pixels
            if not same:
                self.box = union(self.box, content_box(pixels, self.W, self.H))
            self.lap("box")
            if not same:
                self.write(pixels)
        except (GLib.Error, BrokenPipeError, ValueError) as err:
            self.fail(f"snapshot {t:.3f}s failed: {err}")
            return
        # a drawn frame identical to the one before is not written again (it is held like a still one)
        self.advance(t, wrote=not same)

    def write(self, pixels):
        self.encoder.stdin.write(pixels)
        self.last_pixels = pixels
        self.written.append(self.frame)

    def advance(self, t, wrote):
        piece = self.pieces[self.index]
        # the last frame of a piece is always written: the overlay must last to its end (a held run up to the end
        # would otherwise end the stream early, and the compositor passes the picture under it through)
        if not wrote and self.frame == int(piece["to"]) - 1:
            try:
                self.write(self.last_pixels)
            except (BrokenPipeError, ValueError) as err:
                self.fail(f"write {t:.3f}s failed: {err}")
                return
        self.frame += 1
        self.done_frames += 1
        if self.done_frames % 15 == 0 or self.done_frames == self.total_frames:
            emit("progress", done=self.done_frames, total=self.total_frames)
        GLib.idle_add(self.seek_next)

    def rgba(self, texture):
        w, h = texture.get_width(), texture.get_height()
        if (w, h) != (self.W, self.H):
            # HiDPI output: downscale with GSK so frames always match the plan.
            snapshot = Gtk.Snapshot()
            snapshot.append_scaled_texture(texture, Gsk.ScalingFilter.TRILINEAR, Graphene.Rect().init(0, 0, self.W, self.H))
            node = snapshot.to_node()
            texture = self.view.get_native().get_renderer().render_texture(node, Graphene.Rect().init(0, 0, self.W, self.H))
        downloader = Gdk.TextureDownloader.new(texture)
        downloader.set_format(Gdk.MemoryFormat.R8G8B8A8)
        data, stride = downloader.download_bytes()
        buf = data.get_data()
        row = self.W * 4
        if stride == row:
            return bytes(buf)
        return b"".join(buf[y * stride:y * stride + row] for y in range(self.H))

    def finish_piece(self):
        self.close_encoder()
        if not self.failed:
            self.next_piece()

    def close_encoder(self):
        if not self.encoder:
            return
        enc, self.encoder = self.encoder, None
        try:
            enc.stdin.close()
        except BrokenPipeError:
            pass
        self.lap("write")
        code = enc.wait()
        err = enc.stderr.read().decode(errors="replace").strip()
        self.lap("encode")
        if self.failed:
            return
        if code != 0:
            self.fail(f"ffmpeg exited {code}: {err[-400:]}")
            return
        os.replace(self.encoder_tmp, self.encoder_out)
        piece = self.pieces[self.index]
        emit("piece", id=piece["id"], out=self.encoder_out, start=int(piece["from"]), end=int(piece["to"]), written=self.written, box=self.box,
             held=self.held_total, verified=self.verified, drawnEveryFrame=self.refused,
             seconds=round(time.monotonic() - self.piece_t0, 3), stages={k: round(v, 3) for k, v in self.stages.items()})

    def fail(self, message):
        if self.failed:
            return
        self.failed = message
        log.error(message)
        emit("error", message=message)
        if self.encoder:
            try:
                self.encoder.kill()
            except OSError:
                pass
        self.quit()


gi.require_version("Gsk", "4.0")
gi.require_version("Graphene", "1.0")
from gi.repository import Graphene, Gsk  # noqa: E402


def main():
    if len(sys.argv) != 2:
        log.error("usage: overlay-render.py <job.json>")
        return 2
    with open(sys.argv[1], encoding="utf-8") as fh:
        job = json.load(fh)
    app = Renderer(job)
    app.run([])
    return 1 if app.failed else 0


if __name__ == "__main__":
    sys.exit(main())
