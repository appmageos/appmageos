# A stand-in for the remote desktop page: GStreamer's own webrtcbin in a process of its own, so that a test can freeze it
# like a phone that drops off the network. Signaling goes through stdin and stdout, a JSON message a line; so do
# {"type": "state"}, {"type": "packets"} and {"type": "picture"}, what this side sees: the size of the picture and the
# colours of a grid of 12 by 8 spots in it. {"type": "input"} goes into the input channel.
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
        self.picture = None
        self.pipeline = Gst.Pipeline()
        self.peer = Gst.ElementFactory.make("webrtcbin")
        self.peer.set_property("bundle-policy", GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE)
        self.pipeline.add(self.peer)
        self.peer.connect("on-ice-candidate", lambda _, line, text: say({"type": "ice-candidate", "candidate": {"candidate": text, "sdpMLineIndex": line}}))
        # Ready before the first packet: one that finds nothing linked ends the stream.
        self.video = Gst.parse_bin_from_description("queue name=packets ! decodebin ! videoconvert ! video/x-raw,format=RGB ! appsink name=seen sync=false async=false "
                                                    "max-buffers=1 drop=true emit-signals=true", False)
        # Not left to the parser: it would take videoconvert's input, which is free until something is decoded.
        self.video.add_pad(Gst.GhostPad.new("sink", self.video.get_by_name("packets").get_static_pad("sink")))
        self.video.get_by_name("seen").connect("new-sample", self.see)
        self.sound = Gst.ElementFactory.make("fakesink")
        self.sound.set_property("async", False)
        self.sound.set_property("sync", False)
        self.pipeline.add(self.video)
        self.pipeline.add(self.sound)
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
        elif message["type"] == "input":
            self.channel.emit("send-string", json.dumps(message["input"]))

    def pad(self, _, pad):
        video = "video" in pad.get_current_caps().to_string()
        if video:
            pad.add_probe(Gst.PadProbeType.BUFFER, self.count)
        linked = pad.link((self.video if video else self.sound).get_static_pad("sink"))
        if linked != Gst.PadLinkReturn.OK:
            print(f"viewer: the {'video' if video else 'sound'} was not linked: {linked}", file=sys.stderr, flush=True)

    def see(self, sink):
        sample = sink.emit("pull-sample")
        size = sample.get_caps().get_structure(0)
        width, height = size.get_value("width"), size.get_value("height")
        ok, data = sample.get_buffer().map(Gst.MapFlags.READ)
        if ok:
            stride = (width * 3 + 3) & ~3
            spot = lambda x, y: tuple(data.data[y * stride + x * 3:y * stride + x * 3 + 3])
            self.picture = {"width": width, "height": height,
                            "spots": [[spot((2 * x + 1) * width // 24, (2 * y + 1) * height // 16) for x in range(12)] for y in range(8)]}
            sample.get_buffer().unmap(data)
        return Gst.FlowReturn.OK

    def count(self, *_):
        self.packets += 1
        return Gst.PadProbeReturn.OK


threading.Thread(target=GLib.MainLoop().run, daemon=True).start()
viewer = Viewer()


def report():
    say({"type": "packets", "packets": viewer.packets})
    if viewer.picture:
        say({"type": "picture", "picture": viewer.picture})
    return True


GLib.timeout_add(100, report)
for line in sys.stdin:
    viewer.hear(json.loads(line))
viewer.pipeline.set_state(Gst.State.NULL)
