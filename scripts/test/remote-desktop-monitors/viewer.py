# A stand-in for the remote desktop page: GStreamer's own webrtcbin in a process of its own, so that a test can freeze it
# like a phone that drops off the network. Signaling goes through stdin and stdout, a JSON message a line; so do
# {"type": "state"} and {"type": "packets"}, what this side sees.
import faulthandler, json, sys, threading
import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import GLib, Gst, GstSdp, GstWebRTC

faulthandler.enable()
Gst.init(None)
printing = threading.Lock()


def say(message):
    with printing:
        print(json.dumps(message), flush=True)


def description(kind, text):
    return GstWebRTC.WebRTCSessionDescription.new(getattr(GstWebRTC.WebRTCSDPType, kind), GstSdp.SDPMessage.new_from_text(text)[1])


class Viewer:
    """Connects like the remote desktop page: video and sound in, an input channel. Counts the video packets."""

    def __init__(self):
        self.packets = 0
        self.pipeline = Gst.Pipeline()
        self.peer = Gst.ElementFactory.make("webrtcbin")
        self.peer.set_property("bundle-policy", GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE)
        self.pipeline.add(self.peer)
        self.peer.connect("on-ice-candidate", lambda _, line, text: say({"type": "ice-candidate", "candidate": {"candidate": text, "sdpMLineIndex": line}}))
        self.peer.connect("pad-added", self.pad)
        self.peer.connect("notify::connection-state", lambda peer, _: say({"type": "state", "state": peer.get_property("connection-state").value_nick}))
        self.pipeline.set_state(Gst.State.PLAYING)
        video = "application/x-rtp,media=video,clock-rate=90000,encoding-name={},payload={}"
        caps = ";".join([video.format("H264", 102) + ",packetization-mode=(string)1,profile-level-id=(string)42e01f", video.format("VP8", 96)])
        self.peer.emit("add-transceiver", GstWebRTC.WebRTCRTPTransceiverDirection.RECVONLY, Gst.Caps.from_string(caps))
        self.peer.emit("add-transceiver", GstWebRTC.WebRTCRTPTransceiverDirection.RECVONLY,
                       Gst.Caps.from_string("application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload=111,encoding-params=(string)2"))
        self.channel = self.peer.emit("create-data-channel", "appmage-input", None)
        self.peer.emit("create-offer", None, Gst.Promise.new_with_change_func(self.offer))

    def offer(self, promise):
        reply = promise.get_reply()  # kept: the offer in it is freed with it
        text = reply.get_value("offer").sdp.as_text()
        self.peer.emit("set-local-description", description("OFFER", text), Gst.Promise.new())
        say({"type": "offer", "sdp": text})

    def hear(self, message):
        if message["type"] == "answer":
            self.peer.emit("set-remote-description", description("ANSWER", message["sdp"]), Gst.Promise.new())
        elif message["type"] == "ice-candidate":
            candidate = message["candidate"]
            self.peer.emit("add-ice-candidate", candidate.get("sdpMLineIndex") or 0, candidate["candidate"])

    def pad(self, _, pad):
        sink = Gst.ElementFactory.make("fakesink")
        sink.set_property("async", False)
        sink.set_property("sync", False)
        self.pipeline.add(sink)
        sink.sync_state_with_parent()
        if "video" in pad.get_current_caps().to_string():
            pad.add_probe(Gst.PadProbeType.BUFFER, self.count)
        pad.link(sink.get_static_pad("sink"))

    def count(self, *_):
        self.packets += 1
        return Gst.PadProbeReturn.OK


threading.Thread(target=GLib.MainLoop().run, daemon=True).start()
viewer = Viewer()


def report():
    say({"type": "packets", "packets": viewer.packets})
    return True


GLib.timeout_add(100, report)
for line in sys.stdin:
    viewer.hear(json.loads(line))
viewer.pipeline.set_state(Gst.State.NULL)
