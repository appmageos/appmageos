"""One isolated, loopback-only Web Inspector diagnostic session per test site."""
import json
import os
from pathlib import Path
import re
import socket
import sys
import threading
import time
import urllib.request


def spans(record):
    kind = record.get("type", "")
    if re.fullmatch("[A-Za-z]+", kind) and "startTime" in record:
        start = round(record["startTime"] * 1000, 2)
        yield kind, start, round(record.get("endTime", record["startTime"]) * 1000, 2)
    for child in record.get("children", []):
        yield from spans(child)


def record_page(port, result, go, done):
    from websockets.sync.client import connect
    addr = f"127.0.0.1:{port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(40):
        try:
            with opener.open("http://" + addr + "/", timeout=1) as response:
                page = response.read().decode()
        except OSError:
            time.sleep(.2)
            continue
        paths = re.findall(r"/socket/[0-9]+/[0-9]+/WebPage", page)
        if len(paths) == 1:
            break
        time.sleep(.2)
    else:
        result["error"] = "missing inspector target"
        return
    with connect("ws://" + addr + paths[0], open_timeout=3, close_timeout=1) as ws:
        result["protocol"] = []
        while not done.is_set():
            try:
                msg = json.loads(ws.recv(timeout=2))
            except TimeoutError:
                continue
            method = msg.get("method")
            if method and method not in result["protocol"]:
                result["protocol"].append(method)
            params = msg.get("params", {})
            if method == "Target.targetCreated":
                target = params["targetInfo"]["targetId"]
                for i, command in enumerate(["Inspector.enable", "Page.enable", "Network.enable", "Timeline.enable", "Inspector.initialized", "Timeline.start"], 1):
                    payload = dict(id=i, method=command, params={})
                    ws.send(json.dumps(dict(id=i, method="Target.sendMessageToTarget",
                        params=dict(targetId=target, message=json.dumps(payload)))))
            elif method == "Target.dispatchMessageFromTarget":
                inner = json.loads(params["message"])
                if inner.get("id") == 6:
                    if "error" in inner:
                        result["error"] = "Timeline.start rejected"
                        return
                    go()
                if inner.get("method") == "Timeline.eventRecorded":
                    result["events"].extend(spans(inner["params"]["record"]))


def main(url):
    if os.getuid() == 0:
        raise RuntimeError("unprivileged only")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    os.environ["WEBKIT_INSPECTOR_HTTP_SERVER"] = f"127.0.0.1:{port}"
    import gi
    gi.require_version("Gtk", "4.0")
    gi.require_version("WebKit", "6.0")
    from gi.repository import Gtk, GLib, WebKit
    Gtk.init()
    loop = GLib.MainLoop()
    result = {"events": []}
    done = threading.Event()
    view = WebKit.WebView(network_session=WebKit.NetworkSession.new_ephemeral())
    view.get_settings().set_enable_developer_extras(True)
    window = Gtk.Window()
    window.set_decorated(False)
    window.set_default_size(1198, 685)
    window.set_child(view)
    window.present()
    script = Path(__file__).with_name("webkit-navigation.js").read_text()

    def read(sender, response):
        result["timing"] = json.loads(sender.evaluate_javascript_finish(response).to_string())
        if result["timing"] is None:
            GLib.timeout_add(250, collect)
            return
        loop.quit()

    def collect():
        view.evaluate_javascript(script, -1, "phases", None, None, read)
        return False

    def go():
        def navigate():
            if "started" not in result:
                result["started"] = True
                view.load_uri(url)
            return False
        GLib.idle_add(navigate)

    def capture():
        try:
            record_page(port, result, go, done)
        except Exception as exc:
            result["error"] = type(exc).__name__
        if not done.is_set():
            GLib.idle_add(loop.quit)

    thread = threading.Thread(target=capture, daemon=True)

    def loaded(sender, event):
        if event == WebKit.LoadEvent.FINISHED:
            if "started" in result:
                GLib.timeout_add(1200, collect)
            elif not thread.ident:
                thread.start()

    view.connect("load-changed", loaded)
    view.load_uri("about:blank")
    GLib.timeout_add_seconds(30, loop.quit)
    loop.run()
    done.set()
    thread.join(timeout=2.5)
    window.destroy()
    sys.stdout.write(json.dumps(result) + "\n")
    return int(not result.get("timing") or not any(end > start for _, start, end in result["events"]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
