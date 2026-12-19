"""AudioEngine's private GStreamer worker; stdout is bounded JSON protocol only."""
import json
import math
import sys
import threading
from pathlib import Path
import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gst, GLib

Gst.init(None)
loop = GLib.MainLoop()
player = Gst.ElementFactory.make("playbin", "appmage-media")
if player is None:
    raise RuntimeError("GStreamer playbin unavailable")
sink = Gst.ElementFactory.make("pipewiresink", "appmage-media-output")
if sink is None:
    raise RuntimeError("GStreamer PipeWire sink unavailable")
sink.set_property("mode", 1)  # render audio, not a provided/capture stream
if sink.find_property("stream-properties"):
    sink.set_property("stream-properties", Gst.Structure.from_string(
        'props,media.role=(string)Music,node.name=(string)appmage-media-playback')[0])
player.set_property("audio-sink", sink)
player.set_property("video-sink", Gst.ElementFactory.make("fakesink", None))
# pipewiresink is a plain base sink: it plays decoded samples at 1x whatever the segment rate.
# scaletempo applies the rate (pitch kept) before the sink; without it "rate" was acknowledged but not heard.
tempo = Gst.ElementFactory.make("scaletempo", "appmage-media-tempo")
if tempo is None:
    raise RuntimeError("GStreamer scaletempo unavailable")
player.set_property("audio-filter", tempo)
rate = 1.0
status = "idle"
wanted = "idle"  # the state the person asked for; a flushing seek briefly drops PLAYING to PAUSED
pending = None


def emit(value):
    sys.stdout.write(json.dumps(value, separators=(",", ":"), allow_nan=False) + "\n")
    sys.stdout.flush()


def snapshot():
    ok, position = player.query_position(Gst.Format.TIME)
    has_duration, duration = player.query_duration(Gst.Format.TIME)
    return {"status": status, "position": position / Gst.SECOND if ok else 0,
            "duration": duration / Gst.SECOND if has_duration and duration >= 0 else 0,
            "playbackRate": rate}


def finish(error=None):
    global pending
    if pending is not None:
        request = pending
        pending = None
        emit({"id": request["id"], "error": error} if error else
             {"id": request["id"], "state": snapshot()})


def tick():
    if pending:
        if GLib.get_monotonic_time() > pending["deadline"]:
            finish("Decoder acknowledgement timed out")
        elif pending["op"] in ("load", "play", "pause"):
            _, current, target = player.get_state(0)
            expected = Gst.State.PAUSED if pending["op"] == "pause" else Gst.State.PLAYING
            if current == expected and target == Gst.State.VOID_PENDING:
                finish()
    if status in ("playing", "paused"):
        emit({"event": "state", "state": snapshot()})
    return True


def handle(message):
    global pending, rate, status, wanted
    try:
        if not isinstance(message, dict) or not isinstance(message.get("id"), int):
            raise ValueError("Invalid request identity")
        if pending:
            raise ValueError("Decoder busy")
        op = message.get("op")
        value = message.get("value")
        if op == "load":
            if not isinstance(value, str) or not value or len(value) > 4096:
                raise ValueError("Invalid media URI")
            player.set_state(Gst.State.NULL)
            player.set_property("uri", value if "://" in value else Path(value).absolute().as_uri())
            rate = 1.0
            status = "loading"
            wanted = "playing"
            if player.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                failure = player.get_bus().pop_filtered(Gst.MessageType.ERROR)
                detail = str(failure.parse_error()[0]) if failure else "Decoder failed to start"
                raise ValueError(detail)
        elif op in ("play", "pause"):
            target = Gst.State.PLAYING if op == "play" else Gst.State.PAUSED
            wanted = "playing" if op == "play" else "paused"
            if player.set_state(target) == Gst.StateChangeReturn.FAILURE:
                raise ValueError("Decoder state change failed")
        elif op in ("seek", "rate"):
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
                raise ValueError("Invalid numeric value")
            state = snapshot()
            if op == "rate" and not 0.5 <= value <= 2:
                raise ValueError("Invalid playback rate")
            position = value if op == "seek" else state["position"]
            if position < 0 or position > 86400:
                raise ValueError("Invalid seek position")
            next_rate = value if op == "rate" else rate
            if not player.seek(next_rate, Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE,
                               Gst.SeekType.SET, int(position * Gst.SECOND), Gst.SeekType.NONE, 0):
                raise ValueError("Media is not seekable")
            rate = next_rate
        elif op == "volume":
            if not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1.5:
                raise ValueError("Invalid volume")
            player.set_property("volume", value)
            emit({"id": message["id"], "state": snapshot()})
            return False
        else:
            raise ValueError("Unknown decoder operation")
        pending = {"id": message["id"], "op": op, "deadline": GLib.get_monotonic_time() + 8000000}
    except Exception as error:
        emit({"id": message.get("id") if isinstance(message, dict) else None, "error": str(error)[:512]})
    return False


def bus_message(_bus, message):
    global status
    if message.type == Gst.MessageType.ERROR:
        error, _ = message.parse_error()
        status = "error"
        finish(str(error)[:512])
        emit({"event": "state", "state": {**snapshot(), "error": str(error)[:512]}})
    elif message.type == Gst.MessageType.EOS:
        status = "ended"
        finish("Media ended during operation")
        emit({"event": "state", "state": snapshot()})
    elif message.type == Gst.MessageType.STATE_CHANGED and message.src == player:
        _, current, _ = message.parse_state_changed()
        if current == Gst.State.PLAYING:
            status = "playing"
        elif current == Gst.State.PAUSED and not (wanted == "playing" and status == "playing"):
            status = "paused"
    elif message.type == Gst.MessageType.ASYNC_DONE and pending and pending["op"] in ("seek", "rate"):
        finish()


def read_requests():
    # Only one request is accepted at a time by the parent. Bound malicious input.
    while True:
        line = sys.stdin.buffer.readline(65537)
        if not line or len(line) > 65536:
            GLib.idle_add(loop.quit)
            return
        try:
            message = json.loads(line)
        except (ValueError, UnicodeError):
            GLib.idle_add(loop.quit)
            return
        GLib.idle_add(handle, message)


bus = player.get_bus()
bus.add_signal_watch()
bus.connect("message", bus_message)
GLib.timeout_add(200, tick)
threading.Thread(target=read_requests, daemon=True).start()
try:
    loop.run()
finally:
    player.set_state(Gst.State.NULL)
