#!/usr/bin/env python3
"""The machine's WebRTC peer for one MageLink device channel.

GStreamer webrtcbin (the stack appmage-streamd uses) through PyGObject, so no new native build.
RemoteAssistantBridge starts one per channel and talks JSON lines on stdin/stdout. The data
channel carries the channel's already-encrypted records; this process never sees plaintext.

stdin  {"t":"offer","sdp":...,"iceServers":[{"urls":[...],"username":...,"credential":...}]}
       {"t":"ice","candidate":...,"sdpMLineIndex":n}
       {"t":"send","data":"<record text>"}
       {"t":"stats"} | {"t":"close"}
stdout {"t":"answer","sdp":...} {"t":"ice","candidate":...,"sdpMLineIndex":n}
       {"t":"open"} {"t":"message","data":...} {"t":"stats","pairs":[...]} {"t":"closed","reason":...}
       {"t":"log","level":...,"message":...}
"""
import json
import sys
import threading
import urllib.parse

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC  # noqa: E402

MAX_LINE = 2 * 1024 * 1024


_out_lock = threading.Lock()


def out(message):
    # webrtcbin calls back on its own threads; one line at a time.
    with _out_lock:
        try:
            sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        except (BrokenPipeError, ValueError):
            pass


def log(level, message):
    out({"t": "log", "level": level, "message": message})


class Peer:
    def __init__(self, loop):
        self.loop = loop
        self.pipe = Gst.Pipeline.new("device-rtc")
        self.webrtc = Gst.ElementFactory.make("webrtcbin", "webrtc")
        self.webrtc.set_property("bundle-policy", GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE)
        self.pipe.add(self.webrtc)
        self.webrtc.connect("on-ice-candidate", self.on_ice_candidate)
        self.webrtc.connect("on-data-channel", self.on_data_channel)
        self.webrtc.connect("notify::ice-connection-state", self.on_ice_state)
        self.channel = None
        self.is_open = False
        self.closed = False
        self.pipe.set_state(Gst.State.PLAYING)

    # -- ICE servers: only the portal's, from appmage-edge (STUN and TURN, appmage-mesh-network.md
    #    P4-TURN). ICE uses TURN only when nothing direct works.
    def set_ice_servers(self, servers):
        for server in servers or []:
            urls = server.get("urls")
            urls = urls if isinstance(urls, list) else [urls]
            for url in urls:
                if not isinstance(url, str):
                    continue
                if url.startswith("stun:"):
                    self.webrtc.set_property("stun-server", "stun://" + url[5:])
                elif url.startswith("turn:") or url.startswith("turns:"):
                    scheme, rest = url.split(":", 1)
                    user = urllib.parse.quote(str(server.get("username", "")), safe="")
                    cred = urllib.parse.quote(str(server.get("credential", "")), safe="")
                    self.webrtc.emit("add-turn-server", f"{scheme}://{user}:{cred}@{rest}")

    def on_offer(self, sdp_text, ice_servers):
        self.set_ice_servers(ice_servers)
        ok, sdp = GstSdp.SDPMessage.new_from_text(sdp_text)
        if ok != GstSdp.SDPResult.OK:
            return self.close("bad-offer")
        offer = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp)
        promise = Gst.Promise.new_with_change_func(self.on_remote_set, None, None)
        self.webrtc.emit("set-remote-description", offer, promise)

    def on_remote_set(self, promise, *_):
        promise = Gst.Promise.new_with_change_func(self.on_answer_created, None, None)
        self.webrtc.emit("create-answer", None, promise)

    def on_answer_created(self, promise, *_):
        reply = promise.get_reply()
        answer = reply.get_value("answer") if reply else None
        if answer is None:
            return self.close("no-answer")
        self.webrtc.emit("set-local-description", answer, Gst.Promise.new())
        out({"t": "answer", "sdp": answer.sdp.as_text()})

    def on_ice_candidate(self, _element, mline, candidate):
        out({"t": "ice", "candidate": candidate, "sdpMLineIndex": mline})

    def add_ice(self, candidate, mline):
        if candidate:
            self.webrtc.emit("add-ice-candidate", int(mline or 0), candidate)

    def on_ice_state(self, element, _pspec):
        state = element.get_property("ice-connection-state")
        log("info", f"ice-connection-state {state.value_nick}")
        if state in (GstWebRTC.WebRTCICEConnectionState.FAILED,):
            self.close("ice-failed")

    def on_data_channel(self, _element, channel):
        if self.channel is not None:
            return
        self.channel = channel
        channel.connect("on-open", lambda *_: self.opened())
        channel.connect("on-message-string", lambda _c, data: out({"t": "message", "data": data}))
        channel.connect("on-close", lambda *_: self.close("datachannel-closed"))
        channel.connect("on-error", lambda *_: self.close("datachannel-error"))
        if channel.get_property("ready-state") == GstWebRTC.WebRTCDataChannelState.OPEN:
            self.opened()

    def opened(self):
        if not self.is_open:
            self.is_open = True
            out({"t": "open"})

    def send(self, data):
        if self.channel is not None:
            self.channel.emit("send-string", data)

    def stats(self):
        promise = Gst.Promise.new_with_change_func(self.on_stats, None, None)
        self.webrtc.emit("get-stats", None, promise)

    def on_stats(self, promise, *_):
        reply = promise.get_reply()
        if reply is None:
            return
        entries = {}
        for i in range(reply.n_fields()):
            value = reply.get_value(reply.nth_field_name(i))
            if isinstance(value, Gst.Structure):
                entries[reply.nth_field_name(i)] = value
        candidates = {}
        pairs = []
        for key, st in entries.items():
            kind = st.get_value("type")
            nick = kind.value_nick if hasattr(kind, "value_nick") else str(kind)
            if nick in ("local-candidate", "remote-candidate"):
                candidates[str(st.get_value("id"))] = {
                    "side": "local" if nick == "local-candidate" else "remote",
                    "type": str(st.get_value("candidate-type")),
                    "protocol": str(st.get_value("protocol")),
                    "address": str(st.get_value("address")),
                }
        for key, st in entries.items():
            kind = st.get_value("type")
            nick = kind.value_nick if hasattr(kind, "value_nick") else str(kind)
            if nick == "candidate-pair":
                pairs.append({
                    "local": candidates.get(str(st.get_value("local-candidate-id"))),
                    "remote": candidates.get(str(st.get_value("remote-candidate-id"))),
                })
        out({"t": "stats", "pairs": pairs})

    def close(self, reason="closed"):
        if self.closed:
            return
        self.closed = True
        out({"t": "closed", "reason": reason})
        self.pipe.set_state(Gst.State.NULL)
        self.loop.quit()


def main():
    Gst.init(None)
    if Gst.ElementFactory.find("webrtcbin") is None:
        out({"t": "closed", "reason": "no-webrtc"})
        return 2
    loop = GLib.MainLoop()
    peer = Peer(loop)

    def handle(msg):
        kind = msg.get("t")
        if kind == "offer":
            peer.on_offer(msg.get("sdp", ""), msg.get("iceServers"))
        elif kind == "ice":
            peer.add_ice(msg.get("candidate"), msg.get("sdpMLineIndex"))
        elif kind == "send":
            peer.send(msg.get("data", ""))
        elif kind == "stats":
            peer.stats()
        elif kind == "close":
            peer.close("closed")
        return False

    # stdin is read on its own thread; every message is handled on the GLib main loop.
    def reader():
        for line in sys.stdin:
            if len(line) > MAX_LINE:
                break
            if not line.strip():
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if isinstance(msg, dict):
                GLib.idle_add(handle, msg)
        GLib.idle_add(lambda: peer.close("parent-gone") or False)

    threading.Thread(target=reader, daemon=True).start()
    loop.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
