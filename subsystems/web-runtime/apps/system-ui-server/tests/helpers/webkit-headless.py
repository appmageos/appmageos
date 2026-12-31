#!/usr/bin/env python3
"""One page in WebKitGTK, the engine our windows use, on a private invisible display.

Takes the few options of headless Chrome that the layout tests use, so findChrome() in titlebar-layout.js can hand it
out where no Chrome is installed: --window-size=W,H, --dump-dom, --screenshot=FILE and the address; others are ignored.
A page says that it is finished by filling its <pre id="out">; without that element it has 1.5 s after loading.

usage: webkit-headless.py --window-size=1200,800 [--dump-dom] [--screenshot=FILE] ADDRESS
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

DEADLINE_S = 40


def fail(text):
    sys.stderr.write(json.dumps({"level": "error", "component": "webkit-headless", "message": text}) + "\n")
    sys.exit(1)


def display(folder, width, height):
    """A wayfire without plugins or a screen (as HeadlessDisplay.js); returns it and its socket."""
    config = os.path.join(folder, "wayfire.ini")
    with open(config, "w", encoding="utf8") as f:
        f.write(f"[core]\nplugins =\nxwayland = false\n\n[output:HEADLESS-1]\nmode = {width}x{height}@60000\nscale = 1\n")
    env = {**os.environ, "XDG_RUNTIME_DIR": folder, "WLR_BACKENDS": "headless", "WLR_LIBINPUT_NO_DEVICES": "1"}
    for name in ("WAYLAND_DISPLAY", "DISPLAY"):
        env.pop(name, None)
    log_path = os.path.join(folder, "wayfire.log")
    with open(log_path, "wb") as log:
        child = subprocess.Popen(["wayfire", "-c", config], env=env, stdout=log, stderr=log)
    end = time.monotonic() + 15
    while time.monotonic() < end and child.poll() is None:
        with open(log_path, encoding="utf8", errors="replace") as log:
            names = re.findall(r"wayland-[0-9]+", log.read())
        if names and os.path.exists(os.path.join(folder, names[-1])):
            return child, os.path.join(folder, names[-1])
        time.sleep(0.05)
    child.kill()
    with open(log_path, encoding="utf8", errors="replace") as log:
        fail("no private display: " + log.read()[-400:])


def show(address, width, height, dump, picture):
    import gi
    gi.require_version("Gtk", "4.0")
    gi.require_version("WebKit", "6.0")
    from gi.repository import GLib, Gtk, WebKit

    loop, state = GLib.MainLoop(), {"error": None, "loaded": 0.0}
    Gtk.init()
    settings = WebKit.Settings()
    settings.set_allow_file_access_from_file_urls(True)
    settings.set_allow_universal_access_from_file_urls(True)
    settings.set_enable_write_console_messages_to_stdout(False)
    view = WebKit.WebView(settings=settings)
    view.set_size_request(width, height)
    window = Gtk.Window()
    window.set_decorated(False)
    window.set_default_size(width, height)
    window.set_child(view)

    def stop(error=None):
        state["error"] = error
        loop.quit()

    def finished():
        if dump:
            view.evaluate_javascript("document.documentElement.outerHTML", -1, None, None, None, dumped)
        else:
            snapshot()

    def dumped(_view, result):
        try:
            sys.stdout.write(view.evaluate_javascript_finish(result).to_string())
        except GLib.Error as error:
            return stop(error.message)
        snapshot()

    def snapshot():
        if not picture:
            return stop()
        view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.NONE, None, pictured)

    def pictured(_view, result):
        try:
            view.get_snapshot_finish(result).save_to_png(picture)
        except GLib.Error as error:
            return stop(error.message)
        stop()

    def look():
        view.evaluate_javascript("(() => { const o = document.getElementById('out'); return o ? (o.textContent ? 1 : 0) : 2; })()", -1, None, None, None, looked)
        return False

    def looked(_view, result):
        try:
            answer = int(view.evaluate_javascript_finish(result).to_double())
        except GLib.Error as error:
            return stop(error.message)
        if answer == 1 or (answer == 2 and time.monotonic() - state["loaded"] > 1.5):
            finished()
        else:
            GLib.timeout_add(50, look)

    def changed(_view, event):
        if event == WebKit.LoadEvent.FINISHED and not state["loaded"]:
            state["loaded"] = time.monotonic()
            look()

    view.connect("load-changed", changed)
    view.connect("load-failed", lambda _v, _e, uri, error: stop(f"{uri}: {error.message}"))
    view.connect("web-process-terminated", lambda _v, reason: stop(f"the page's process ended: {reason.value_nick}"))
    GLib.timeout_add_seconds(DEADLINE_S, lambda: stop("the page didn't finish"))
    window.present()
    view.load_uri(address)
    loop.run()
    sys.stdout.flush()
    return state["error"]


def main():
    size, dump, picture, address = (1200, 800), False, None, None
    for arg in sys.argv[1:]:
        if arg.startswith("--window-size="):
            size = tuple(int(n) for n in arg.split("=", 1)[1].split(","))
        elif arg == "--dump-dom":
            dump = True
        elif arg.startswith("--screenshot="):
            picture = arg.split("=", 1)[1]
        elif not arg.startswith("--"):
            address = arg
    if not address:
        fail("no address")
    folder = tempfile.mkdtemp(prefix="appmage-webkit-headless-", dir=os.environ.get("XDG_RUNTIME_DIR"))
    child, socket = display(folder, *size)
    try:
        os.environ.update({"WAYLAND_DISPLAY": socket, "GDK_BACKEND": "wayland", "WEBKIT_SKIA_MSAA_SAMPLE_COUNT": "0"})
        error = show(address, *size, dump, picture)
    finally:
        child.send_signal(signal.SIGTERM)
        try:
            child.wait(3)
        except subprocess.TimeoutExpired:
            child.kill()
        shutil.rmtree(folder, ignore_errors=True)
    if error:
        fail(error)


if __name__ == "__main__":
    main()
