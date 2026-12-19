"""Check idle ICE between sandboxed WebKit and a local webrtcbin."""
import faulthandler
import resource
import re
import json
import os
import sys
import tempfile
import time
import gi

if not os.getuid():
    raise SystemExit("Requires a desktop user")
# Never export raw libnice logs, SDP, or candidate addresses.
out = os.fdopen(os.dup(1), "w", buffering=1)
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
faulthandler.enable(file=out, all_threads=False)
log = tempfile.TemporaryFile()
os.dup2(log.fileno(), 1)
os.dup2(log.fileno(), 2)
os.environ.update(G_MESSAGES_DEBUG="libnice", NICE_DEBUG="all", GST_DEBUG="webrtc*:3")
for name, version in (("Gst", "1.0"), ("GstSdp", "1.0"), ("GstWebRTC", "1.0"),
                      ("Gtk", "4.0"), ("WebKit", "6.0")):
    gi.require_version(name, version)
from gi.repository import GLib, Gst, GstSdp, GstWebRTC, Gtk, WebKit

Gtk.init()
Gst.init(None)
loop = GLib.MainLoop()
start = time.monotonic()
events = []
channels = []
passed = False
edge = os.environ.get("WEBKIT_TEST_VARIANT") == "ice-edge"
video = edge or os.environ.get("WEBKIT_TEST_VARIANT") == "ice-video"
relay_sides = set()
config = {"iceServers": [], "bundlePolicy": "max-bundle"}


def record(state):
    events.append([round(time.monotonic() - start, 1), state])
    out.write(json.dumps(events[-1]) + "\n")


def fail(kind, value, tb):
    while tb.tb_next:
        tb = tb.tb_next
    record([kind.__name__, tb.tb_lineno])
    loop.quit()


sys.excepthook = fail
view = WebKit.WebView(network_session=WebKit.NetworkSession.new_ephemeral())
window = Gtk.Window()
window.set_child(view)
pipeline = Gst.Pipeline.new(None)
peer = Gst.ElementFactory.make("webrtcbin")
peer.set_property("bundle-policy", GstWebRTC.WebRTCBundlePolicy.MAX_BUNDLE)
if edge:
    import runpy
    from pathlib import Path
    root = Path(__file__).resolve().parent
    edge_module = runpy.run_path(str(root / "webkit-edge.py"))
    worker, server = edge_module["start_edge"](root / "appmage-edge")
    config.update({"iceTransportPolicy": "relay", "iceServers": [server]})
    peer.set_property("ice-transport-policy", GstWebRTC.WebRTCICETransportPolicy.RELAY)
    ice = peer.get_property("ice-agent")
    if not ice.emit("add-local-ip-address", "127.0.0.1"):
        raise RuntimeError("loopback binding failed")
    if not peer.emit("add-turn-server", worker):
        raise RuntimeError("sender rejected edge")

    record("edge-ready")
    def edge_counts():
        raw = os.pread(log.fileno(), 4_000_000, 0).lower()
        record({key: raw.count(key.encode()) for key in
                ("allocate", "unauthorized", "turn server", "relay candidate", "discovery",
                 "failed", "error", "warning", "invalid", "unauthenticated", "timeout")})
        return False
    GLib.timeout_add_seconds(4, edge_counts)
    GLib.timeout_add_seconds(40, lambda: (loop.quit(), False)[1] if not channels else False)
pipeline.add(peer)


def check_candidate(side, candidate):
    if edge and candidate:
        if " typ relay " not in candidate + " ":
            raise RuntimeError("unexpected direct candidate")
        if side not in relay_sides:
            record(side + "-relay")
            relay_sides.add(side)


def deliver(data):
    check_candidate("sender", data.get("candidate"))
    script = "receive(" + json.dumps(data) + ")"
    view.evaluate_javascript(script, -1, None, None, None, None, None)
    return False


def on_channel(_, channel):
    channels.append(channel)
    channel.connect("on-message-string", lambda dc, text: dc.emit("send-string", text))


def sender_state(element, prop):
    state = element.get_property(prop.name).value_nick
    record("sender-" + prop.name + "-" + state)
    if state == "failed":
        GLib.idle_add(loop.quit)


peer.connect("notify::ice-connection-state", sender_state)
peer.connect("notify::connection-state", sender_state)
peer.connect("on-data-channel", on_channel)
peer.connect("on-ice-candidate", lambda _, i, c: GLib.idle_add(deliver, {"candidate": c, "sdpMLineIndex": i}))
pipeline.set_state(Gst.State.READY)


def call(action, arg):
    record(action)
    promise = Gst.Promise.new()
    peer.emit(action, arg, promise)
    if promise.wait() != Gst.PromiseResult.REPLIED:
        raise RuntimeError(action)
    return promise


def receive(_, value):
    global passed
    msg = json.loads(value.to_string())
    if "offer" in msg:
        if video:
            pt = int(re.search(r"(?im)^a=rtpmap:(\d+) H264/90000", msg["offer"])[1])
            pattern = Gst.parse_bin_from_description(
                "videotestsrc is-live=true pattern=ball ! video/x-raw,width=320,height=240,framerate=5/1 "
                "! openh264enc ! h264parse ! rtph264pay config-interval=-1 aggregate-mode=zero-latency "
                f"pt={pt} ! capsfilter caps=application/x-rtp,media=video,encoding-name=H264,payload={pt},clock-rate=90000",
                True)
            pipeline.add(pattern)
            pattern.sync_state_with_parent()
            sink = peer.request_pad_simple("sink_%u")
            if pattern.get_static_pad("src").link(sink) != Gst.PadLinkReturn.OK:
                raise RuntimeError("link")
        _, sdp = GstSdp.SDPMessage.new()
        GstSdp.sdp_message_parse_buffer(msg["offer"].encode(), sdp)
        desc = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp)
        call("set-remote-description", desc)
        promise = call("create-answer", None)
        reply = promise.get_reply()
        answer = reply.get_value("answer").copy()
        if video:
            record(re.findall(r"a=(sendonly|sendrecv|recvonly|inactive)", answer.sdp.as_text()))
        call("set-local-description", answer)
        deliver({"answer": answer.sdp.as_text()})
        pipeline.set_state(Gst.State.PLAYING)
    elif "candidate" in msg:
        check_candidate("browser", msg["candidate"])
        peer.emit("add-ice-candidate", msg["sdpMLineIndex"], msg["candidate"])
    elif "sample" in msg:
        record({key: int(msg["sample"][key]) for key in
                ("frames", "width", "ready", "decoded", "tracks", "attached", "ontrack")})
    elif msg.get("event") in {"connected", "completed", "checking", "disconnected", "failed",
                              "error", "first", "last", "open", "closed"}:
        state = msg["event"]
        record("browser-" + state)
        if state in {"failed", "error", "last", "closed"}:
            passed = state == "last" and any(s == "browser-first" for _, s in events)
            loop.quit()


manager = view.get_user_content_manager()
manager.connect("script-message-received::result", receive)
assert manager.register_script_message_handler("result", None)
window.present()
view.load_html("""<!doctype html><title>Local ICE idle test</title><video muted autoplay playsinline></video><script>
const post = m => window.webkit.messageHandlers.result.postMessage(JSON.stringify(m));
const event = event => post({event});
const pc = new RTCPeerConnection(PEER_CONFIG);
const channel = pc.createDataChannel("idle");
let frames = 0, initial = 0, ontrack = 0;
const video = document.querySelector("video");
async function sample() {
    if(!VIDEO_TEST)return;
    let decoded=0;
    for(const s of (await pc.getStats()).values())
        if(s.type==="inbound-rtp")decoded+=s.framesDecoded||0;
    post({sample:{frames,decoded,ontrack,width:video.videoWidth,ready:video.readyState,
          tracks:pc.getReceivers().length,attached:video.srcObject?.getTracks().length||0}});
}
if (VIDEO_TEST) {
    pc.addTransceiver("video", {direction:"recvonly"});
    const attach=track=>{
        if(!track || video.srcObject?.getTracks().includes(track))return;
        video.srcObject=new MediaStream([track]);
        video.play().catch(()=>event("error"));
    };
    pc.ontrack = e => {ontrack++;attach(e.track)};
    pc.onconnectionstatechange=()=>{
        if(pc.connectionState==="connected")
            attach(pc.getReceivers().find(r=>r.track.kind==="video")?.track);
    };
    function presented() {frames++;video.requestVideoFrameCallback(presented)}
    video.requestVideoFrameCallback(presented);
}
const pending = [];
let ready = false;
async function receive(m) {
    try {
        if (m.answer) {
            await pc.setRemoteDescription({type:"answer",sdp:m.answer});
            ready=true;
            for(const c of pending) await pc.addIceCandidate(c);
        } else if(ready) await pc.addIceCandidate(m);
        else pending.push(m);
    } catch { event("error") }
}
pc.oniceconnectionstatechange=()=>event(pc.iceConnectionState);
pc.onicecandidate=e=>{if(e.candidate)post(e.candidate.toJSON())};
channel.onopen=()=>{event("open");channel.send("first")};
channel.onmessage=async e=>{
    await sample();
    if(e.data==="last" && VIDEO_TEST && !(initial>0 && frames>initial)) return event("error");
    event(e.data);
    if(e.data==="first") {
        setTimeout(()=>{initial=frames;sample()},10000);
        setTimeout(()=>channel.send("last"),100000);
    }
};
(async()=>{const offer=await pc.createOffer();post({offer:offer.sdp});await pc.setLocalDescription(offer)})()
    .catch(()=>event("error"));
</script>""".replace("VIDEO_TEST", json.dumps(video)).replace("PEER_CONFIG", json.dumps(config)), "https://fixture.invalid/")
GLib.timeout_add_seconds(135, lambda: (loop.quit(), False)[1])
loop.run()
if edge:
    passed = passed and relay_sides == {"sender", "browser"}
pipeline.set_state(Gst.State.NULL)
window.destroy()
raw = os.pread(log.fileno(), 4_000_000, 0).lower()
if edge:
    record(edge_module["SUMMARY"]["edge"]())
    from collections import Counter
    codes = Counter(re.findall(rb"(?:error |code[:= ]+)([3456][0-9]{2})", raw))
    record({"codes": {k.decode(): v for k,v in codes.items()}})
    record({k: raw.count(k.encode()) for k in ("permission", "channel bind", "send indication", "forbidden", "integrity", "stun error", "unmatched", "socket error", "401", "403", "438", "400", "420", "487", "allocation mismatch", "stun message", "pair failed")})
counts = {key: raw.count(key.encode()) for key in (
    "keepalive stun-cc req", "keepalive for selected pair", "consent for stream", "timed out!", "error")}
out.write(json.dumps(dict(passed=passed, events=events, counts=counts)) + "\n")
sys.exit(0 if passed else 1)
