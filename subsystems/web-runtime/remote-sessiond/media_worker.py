#!/usr/bin/env python3
import argparse
import asyncio
import contextlib
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from urllib.parse import urlparse
from urllib.parse import quote

import websockets

import gi
gi.require_version("Gst", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("GstSdp", "1.0")
from gi.repository import Gio, GLib, Gst, GstSdp, GstWebRTC


PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
REQUEST_IFACE = "org.freedesktop.portal.Request"
SESSION_IFACE = "org.freedesktop.portal.Session"
LOG_FILE = None


def turn_uris(turn_server):
    """webrtcbin TURN URIs (turn://user:pass@host:port) for every edge the portal handed out in
    `urls` (appmage-mesh-network.md P4-TURN-2, §13.5 F4: when the edge carrying the stream dies,
    the relay moves to another). Nothing else: no single `url`, no default."""
    turn_server = turn_server or {}
    urls = turn_server.get("urls") or []
    user = quote(str(turn_server.get("username") or ""), safe="")
    password = quote(str(turn_server.get("credential") or ""), safe="")
    out = []
    for url in urls:
        parsed = urlparse(str(url).strip())
        if parsed.scheme not in ("turn", "turns"):
            continue
        out.append(f"{parsed.scheme}://{user}:{password}@{parsed.netloc}{parsed.path}")
    return out


def stun_uri(turn_server):
    """webrtcbin's one STUN server: the first edge's (`stun`), or none. No third-party STUN."""
    for url in (turn_server or {}).get("stun") or []:
        url = str(url).strip()
        if url.startswith("stun:"):
            return "stun://" + url[len("stun:"):].lstrip("/")
    return None


def log(message):
    line = f"[remote-media] {message}"
    print(line, flush=True)
    if LOG_FILE:
        try:
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception as error:
            print(f"[remote-media] log file write failed: {error}", file=sys.stderr, flush=True)


def variant_dict(values):
    return GLib.Variant("a{sv}", values)


def unwrap_variant(value):
    if isinstance(value, GLib.Variant):
        return value.unpack()
    return value


def captured_monitor():
    """The name of the monitor the portal's chooser shared last (appmage-capture-chooser keeps it)."""
    try:
        with open(os.path.join(os.environ["XDG_RUNTIME_DIR"], "appmage", "capture-chooser.json"), encoding="utf-8") as f:
            chosen = json.load(f).get("chosen") or ""
    except (KeyError, OSError, ValueError):
        return None
    return chosen[len("Monitor: "):].split(" ", 1)[0] if chosen.startswith("Monitor: ") else None


class PortalScreenCast:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def call(self, method, params):
        return self.bus.call_sync(
            PORTAL_BUS,
            PORTAL_PATH,
            SCREENCAST_IFACE,
            method,
            params,
            None,
            Gio.DBusCallFlags.NONE,
            10000,
            None,
        )

    def wait_response(self, request_path):
        loop = GLib.MainLoop()
        result = {}
        timer_id = GLib.timeout_add_seconds(8, lambda: (result.setdefault("timeout", True), loop.quit(), False)[2])

        def on_signal(_conn, _sender, _path, _iface, _signal, parameters, _user_data):
            response, payload = parameters.unpack()
            result["response"] = response
            result["payload"] = payload
            loop.quit()

        sub_id = self.bus.signal_subscribe(
            None,
            REQUEST_IFACE,
            "Response",
            request_path,
            None,
            Gio.DBusSignalFlags.NONE,
            on_signal,
            None,
        )
        loop.run()
        if timer_id:
            GLib.source_remove(timer_id)
        self.bus.signal_unsubscribe(sub_id)
        if result.get("timeout"):
            raise RuntimeError(f"portal request timed out path={request_path}")
        if result.get("response") != 0:
            raise RuntimeError(f"portal request rejected response={result.get('response')}")
        return result.get("payload") or {}

    def request(self, method, params):
        log(f"portal request {method}")
        loop = GLib.MainLoop()
        result = {}
        request_path_holder = {"path": None}
        timer_id = GLib.timeout_add_seconds(8, lambda: (result.setdefault("timeout", True), loop.quit(), False)[2])

        def on_signal(_conn, _sender, path, _iface, _signal, parameters, _user_data):
            expected = request_path_holder.get("path")
            if expected and path != expected:
                return
            response, payload = parameters.unpack()
            result["path"] = path
            result["response"] = response
            result["payload"] = payload
            loop.quit()

        sub_id = self.bus.signal_subscribe(
            None,
            REQUEST_IFACE,
            "Response",
            None,
            None,
            Gio.DBusSignalFlags.NONE,
            on_signal,
            None,
        )
        try:
            request_path_holder["path"] = self.call(method, params).unpack()[0]
            loop.run()
        finally:
            if timer_id:
                GLib.source_remove(timer_id)
            self.bus.signal_unsubscribe(sub_id)

        if result.get("timeout"):
            raise RuntimeError(f"portal request timed out path={request_path_holder.get('path')}")
        if result.get("response") != 0:
            raise RuntimeError(f"portal request rejected response={result.get('response')}")
        payload = result.get("payload") or {}
        log(f"portal response {method}")
        return payload

    def open_pipewire_remote(self, session_handle):
        fd_list = Gio.UnixFDList()
        result, out_fds = self.bus.call_with_unix_fd_list_sync(
            PORTAL_BUS,
            PORTAL_PATH,
            SCREENCAST_IFACE,
            "OpenPipeWireRemote",
            GLib.Variant("(oa{sv})", (session_handle, {})),
            None,
            Gio.DBusCallFlags.NONE,
            -1,
            fd_list,
            None,
        )
        handle = result.unpack()[0]
        return out_fds.get(handle)

    def close_session(self, session_handle):
        if not session_handle:
            return
        log("portal session close requested")
        self.bus.call_sync(
            PORTAL_BUS,
            session_handle,
            SESSION_IFACE,
            "Close",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            5000,
            None,
        )
        log("portal session closed")

    def create_stream(self):
        token = f"appmage_{uuid.uuid4().hex}"
        create_payload = self.request(
            "CreateSession",
            GLib.Variant("(a{sv})", ({
                "handle_token": GLib.Variant("s", f"{token}_create"),
                "session_handle_token": GLib.Variant("s", f"{token}_session"),
            },)),
        )
        session_handle = unwrap_variant(create_payload.get("session_handle"))
        if not session_handle:
            raise RuntimeError("portal did not return a session_handle")

        self.request(
            "SelectSources",
            GLib.Variant("(oa{sv})", (session_handle, {
                "handle_token": GLib.Variant("s", f"{token}_select"),
                "types": GLib.Variant("u", 1),
                "multiple": GLib.Variant("b", False),
                # The browser renders its local pointer without video latency.
                # Do not bake the compositor cursor into captured frames.
                "cursor_mode": GLib.Variant("u", 1),
            })),
        )
        start_payload = self.request(
            "Start",
            GLib.Variant("(osa{sv})", (session_handle, "", {
                "handle_token": GLib.Variant("s", f"{token}_start"),
            })),
        )
        streams = unwrap_variant(start_payload.get("streams"))
        if not streams:
            raise RuntimeError("portal did not return streams")
        node_id = int(streams[0][0])
        stream_properties = unwrap_variant(streams[0][1]) if len(streams[0]) > 1 else {}
        pipewire_serial = unwrap_variant(stream_properties.get("pipewire-serial")) \
            if isinstance(stream_properties, dict) else None
        # Portal v6 deprecates transient node IDs for targeting because they
        # can be reused after node destruction. PipeWire 1.6 expects the
        # stable object serial when the backend provides it.
        stream_target = int(pipewire_serial) if pipewire_serial is not None else node_id
        fd = self.open_pipewire_remote(session_handle)
        log(
            f"portal stream ready node={node_id} serial={pipewire_serial} "
            f"target={stream_target} fd={fd}"
        )
        return session_handle, fd, stream_target


class WebRtcWorker:
    def __init__(self, descriptor):
        self.descriptor = descriptor
        self.ws = None
        self.pipeline = None
        self.webrtc = None
        self.loop = None
        self.portal = None
        self.portal_session = None
        self.pipewire_fd = None
        self.pipewire_node = None
        self.bus_thread = None
        self.bus_stop = threading.Event()
        self.video_rtp_count = 0
        self.audio_rtp_count = 0
        self.input_socket = None
        self.input_lock = threading.Lock()
        self.clipboard_channel = None
        self.clipboard_stop = threading.Event()
        self.clipboard_thread = None
        self.auth_channel = None
        self.auth_in_progress = False
        self.active_video_size = None
        self.video_codec = "vp8"

    def signaling_url(self):
        base = self.descriptor.get("agentManagerUrl") or "http://localhost:4036"
        url = urlparse(base)
        scheme = "wss" if url.scheme == "https" else "ws"
        authority = url.netloc or "localhost:4036"
        session_id = self.descriptor["sessionId"]
        token = self.descriptor.get("signalingToken") or ""
        return f"{scheme}://{authority}/agent/remote-worker/{session_id}?token={token}"

    async def send(self, payload):
        if self.ws:
            await self.ws.send(json.dumps(payload))

    def setup_pipeline(self):
        if self.descriptor.get("loginState") == "awaiting-credentials":
            return self.setup_login_pipeline()
        try:
            self._setup_pipeline_once()
        except RuntimeError as err:
            # Reconnecting within the same live desktop session reliably hits
            # "Portal PipeWire stream did not negotiate: timeout" — a stale
            # PipeWire-side stream/node from the prior session's capture that
            # a plain `set_state(NULL)` teardown doesn't always fully release
            # server-side (confirmed live: manually restarting the user's
            # PipeWire services unwedges it every time). Automate that
            # recovery instead of requiring manual intervention: tear down
            # whatever partially started, bounce PipeWire, and retry once.
            log(f"pipeline setup failed ({err}); attempting recovery")
            self.stop()
            if self._other_active_sessions():
                # PipeWire is one shared per-user instance — restarting it out
                # from under a sibling session's already-working capture
                # stream would break that session too. There's no dedup guard
                # preventing two concurrent "virtual" sessions to the same
                # machine/user (only "shadow" mode has one), so this can
                # genuinely happen. Safer to just let this attempt fail than
                # risk taking down someone else's active connection.
                log("other remote-media sessions are active; skipping PipeWire restart, retrying as-is")
                self._setup_pipeline_once()
                return
            self._restart_pipewire()
            self._setup_pipeline_once()

    def _other_active_sessions(self):
        session_id = self.descriptor.get("sessionId") or ""
        try:
            result = subprocess.run(
                ["systemctl", "list-units", "--type=service", "--state=running",
                 "appmage-remote-media@*.service", "--no-legend", "--plain"],
                capture_output=True, text=True, timeout=10, check=False,
            )
            units = [line.split()[0] for line in result.stdout.splitlines() if line.strip()]
            others = [u for u in units if session_id not in u]
            return len(others) > 0
        except Exception as err:
            log(f"sibling session check failed: {err}; assuming siblings may exist")
            return True  # fail safe: don't restart shared pipewire if we can't be sure

    def _restart_pipewire(self):
        try:
            subprocess.run(
                ["systemctl", "--user", "restart", "pipewire", "pipewire-pulse", "wireplumber"],
                timeout=15, check=True,
            )
            time.sleep(1.5)  # give the new pipewire instance a moment to be ready for clients
        except Exception as err:
            log(f"pipewire restart failed: {err}")

    def _setup_pipeline_once(self):
        log("setup pipeline: requesting native portal PipeWire screencast")
        self.portal = PortalScreenCast()
        self.portal_session, self.pipewire_fd, self.pipewire_node = self.portal.create_stream()
        video_source = (
            f"appmagepipewiresrc name=videosrc fd={self.pipewire_fd} "
            f"node-id={self.pipewire_node}"
        )
        log("setup pipeline: building gstreamer pipeline")

        fps = self.video_fps(self.descriptor.get("displayTarget") or {})
        target = self.descriptor.get("displayTarget") or {}
        target_width, target_height = self.video_size(target)
        self.active_video_size = (target_width, target_height, fps)
        log(f"video target width={target_width} height={target_height} fps={fps}")
        audio_source = self.desktop_audio_source()
        bitrate = self.video_bitrate(target_width, target_height, fps)
        encoder_pipeline = self.video_encoder_pipeline(bitrate, fps)
        audio_pipeline = ""
        if self.descriptor.get("audio", {}).get("output", True) and audio_source:
            audio_pipeline = f"""
            pulsesrc device=\"{audio_source}\" do-timestamp=true
              ! audioconvert ! audioresample
              ! opusenc audio-type=restricted-lowdelay bitrate=64000
              ! rtpopuspay name=audiopay pt=111
              ! application/x-rtp,media=audio,encoding-name=OPUS,payload=111,clock-rate=48000
              ! webrtc.
            """
        pipeline_desc = f"""
            webrtcbin name=webrtc bundle-policy=max-bundle
            {video_source}
              ! queue name=videoqueue max-size-buffers=2 leaky=downstream
              ! videoconvert name=videoconvert0
              ! videoscale name=videoscale0 add-borders=true
              ! videorate name=videorate0
              ! capsfilter name=videocaps caps-change-mode=delayed caps=video/x-raw,format=I420,width={target_width},height={target_height},framerate={fps}/1,pixel-aspect-ratio=1/1
              ! queue max-size-buffers=2 leaky=downstream
              ! {encoder_pipeline}
              ! queue name=encodedqueue max-size-buffers=2 leaky=downstream
              ! rtpvp8pay name=videopay pt=96 mtu=1200 picture-id-mode=15-bit
              ! tee name=videortptee
            videortptee.
              ! queue name=videortptap max-size-buffers=2 leaky=downstream
              ! fakesink sync=false async=false
            videortptee.
              ! queue name=videowebrtcqueue max-size-buffers=2 leaky=downstream
              ! application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000
              ! webrtc.
            {audio_pipeline}
        """
        self.pipeline = Gst.parse_launch(pipeline_desc)
        self.webrtc = self.pipeline.get_by_name("webrtc")
        self.configure_ice()
        self.webrtc.connect("on-ice-candidate", self.on_ice_candidate)
        self.webrtc.connect("on-data-channel", self.on_data_channel)
        source_probe = "videosrc"
        self.install_caps_probe(source_probe, "video-source")
        self.install_buffer_probe(source_probe, "video-source")
        self.install_caps_probe("videocaps", "video-capsfilter")
        self.install_caps_probe("videorate0", "video-rate")
        self.install_buffer_probe("videorate0", "video-rate")
        self.install_caps_probe("videoenc", "video-encoded")
        self.install_buffer_probe("videoenc", "video-encoded")
        self.install_buffer_probe("encodedqueue", "video-encoded-queue")
        self.install_sink_buffer_probe("videopay", "video-payloader-sink")
        self.install_rtp_probe("videopay", "video")
        if audio_pipeline:
            self.install_rtp_probe("audiopay", "audio")
        self.start_bus_monitor()
        state_result = self.pipeline.set_state(Gst.State.PLAYING)
        if state_result == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("remote media pipeline failed to start")
        log("gstreamer pipeline started")

    def configure_ice(self):
        """Only the portal's appmage-edge STUN and TURN (P4-TURN-2)."""
        turn_server = self.descriptor.get("turnServer")
        stun = stun_uri(turn_server)
        if stun:
            self.webrtc.set_property("stun-server", stun)
        uris = turn_uris(turn_server)
        for i, turn_uri in enumerate(uris):
            if i == 0:
                self.webrtc.set_property("turn-server", turn_uri)
            elif not self.webrtc.emit("add-turn-server", turn_uri):
                log("TURN server rejected by webrtcbin")
        log(f"ICE configured stun={'yes' if stun else 'no'} turn={len(uris)}")

    def setup_login_pipeline(self):
        """Establish WebRTC before an OS identity exists; the browser renders login UI."""
        target = self.descriptor.get("displayTarget") or {}
        target_width, target_height = self.video_size(target)
        pipeline_desc = f"""
            webrtcbin name=webrtc bundle-policy=max-bundle
            videotestsrc is-live=true pattern=black
              ! video/x-raw,width={target_width},height={target_height},framerate=5/1
              ! videoconvert
              ! vp8enc deadline=1 cpu-used=16 keyframe-max-dist=10 target-bitrate=180000
              ! rtpvp8pay pt=96 mtu=1200 picture-id-mode=15-bit
              ! application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000
              ! webrtc.
        """
        self.pipeline = Gst.parse_launch(pipeline_desc)
        self.webrtc = self.pipeline.get_by_name("webrtc")
        self.configure_ice()
        self.webrtc.connect("on-ice-candidate", self.on_ice_candidate)
        self.webrtc.connect("on-data-channel", self.on_data_channel)
        self.start_bus_monitor()
        state_result = self.pipeline.set_state(Gst.State.PLAYING)
        if state_result == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("pre-login media pipeline failed to start")
        log("pre-login WebRTC pipeline started")

    def desktop_audio_source(self):
        try:
            result = subprocess.run(
                ["pactl", "get-default-sink"],
                text=True, capture_output=True, timeout=3, check=True,
            )
            sink = result.stdout.strip()
            if not sink or any(character in sink for character in '\"\\\n\r'):
                raise ValueError("invalid default sink name")
            source = f"{sink}.monitor"
            log(f"desktop audio source={source}")
            return source
        except Exception as err:
            log(f"desktop audio disabled: unable to resolve sink monitor: {err}")
            return None

    def video_size(self, target):
        dpr = max(0.5, min(float(target.get("devicePixelRatio") or 1), 4.0))
        width = int(target.get("nativeWidth") or (target.get("cssWidth") or target.get("width") or 1280) * dpr)
        height = int(target.get("nativeHeight") or (target.get("cssHeight") or target.get("height") or 720) * dpr)
        scale = min(1.0, 1920 / max(width, 1), 1080 / max(height, 1))
        width = max(320, int(width * scale)) & ~1
        height = max(240, int(height * scale)) & ~1
        source_size = self.capture_output_size()
        if source_size:
            source_width, source_height = source_size
            # Fit the encoded frame itself to the captured output's aspect
            # ratio.  Asking videoscale to add borders puts black pixels
            # inside the WebRTC frame, where the browser cannot distinguish
            # them from interactive desktop pixels.  That made absolute
            # pointer error grow towards both edges in embedded mode.
            fit = min(width / source_width, height / source_height)
            width = max(320, int(source_width * fit)) & ~1
            height = max(240, int(source_height * fit)) & ~1
        return width, height

    def capture_output_size(self):
        cached = getattr(self, "_capture_output_size", None)
        if cached:
            return cached
        try:
            result = subprocess.run(
                ["wlr-randr", "--json"],
                text=True, capture_output=True, timeout=3, check=True,
            )
            document = json.loads(result.stdout)
            outputs = document.get("outputs", []) if isinstance(document, dict) else document
            shown = captured_monitor()
            output = next((item for item in outputs if item.get("name") == shown), None) \
                or next((item for item in outputs if item.get("enabled")), outputs[0] if outputs else None)
            mode = next((item for item in (output or {}).get("modes", []) if item.get("current")), None)
            width = int((mode or {}).get("width") or (output or {}).get("width") or 0)
            height = int((mode or {}).get("height") or (output or {}).get("height") or 0)
            if width > 0 and height > 0:
                self._capture_output_size = (width, height)
                log(f"capture output width={width} height={height}")
                return self._capture_output_size
        except Exception as error:
            log(f"capture output geometry unavailable: {error}")
        return None

    def video_fps(self, target):
        return max(10, min(int(target.get("preferredFps") or 30), 30))

    def video_bitrate(self, width, height, fps):
        # Screen content needs less bandwidth than camera video. Keep enough
        # headroom for text edges while bounding both relay traffic and CPU.
        return max(650_000, min(8_000_000, int(width * height * fps * 0.085)))

    def video_encoder_pipeline(self, bitrate, fps):
        self.encoder_kind = "vp8"
        log("video encoder selected kind=vp8 hardware=false")
        return (
            "vp8enc name=videoenc deadline=1 cpu-used=16 threads=4 "
            f"lag-in-frames=0 keyframe-max-dist={fps * 2} "
            f"target-bitrate={bitrate} static-threshold=100"
        )

    def apply_display_target(self, target):
        if not self.pipeline:
            return
        width, height = self.video_size(target or {})
        fps = self.video_fps(target or {})
        requested = (width, height, fps)
        if requested == self.active_video_size:
            return
        capsfilter = self.pipeline.get_by_name("videocaps")
        if capsfilter:
            caps = Gst.Caps.from_string(
                f"video/x-raw,format=I420,width={width},height={height},"
                f"framerate={fps}/1,pixel-aspect-ratio=1/1"
            )
            capsfilter.set_property("caps", caps)
            sink_pad = capsfilter.get_static_pad("sink")
            if sink_pad:
                sink_pad.send_event(Gst.Event.new_reconfigure())
        encoder = self.pipeline.get_by_name("videoenc")
        if encoder:
            bitrate = self.video_bitrate(width, height, fps)
            encoder.set_property("target-bitrate", bitrate)
            encoder.set_property("keyframe-max-dist", fps * 2)
        self.active_video_size = requested
        log(
            "display target applied with live caps renegotiation "
            f"width={width} height={height} fps={fps} "
            f"bitrate={self.video_bitrate(width, height, fps)}"
        )

    def on_data_channel(self, _webrtc, channel):
        label = channel.get_property("label")
        log(f"data channel received label={label}")
        if label in {"appmage-input", "appmage-pointer"}:
            channel.connect("on-message-string", self.on_input_message)
        elif label == "appmage-clipboard":
            self.clipboard_channel = channel
            channel.connect("on-message-string", self.on_clipboard_message)
            channel.connect("on-open", self.on_clipboard_open)
        elif label == "appmage-auth" and self.descriptor.get("loginState") == "awaiting-credentials":
            self.auth_channel = channel
            channel.connect("on-message-string", self.on_auth_message)

    def on_auth_message(self, channel, message):
        if self.auth_in_progress:
            channel.emit("send-string", json.dumps({"type": "auth-result", "ok": False, "error": "Authentication is already in progress"}))
            return
        try:
            payload = json.loads(str(message))
            if payload.get("type") != "authenticate":
                return
            username = str(payload.get("username") or "")
            password = str(payload.get("password") or "")
            if not username or not password or len(password) > 16384:
                raise ValueError("Enter a username and password")
        except Exception as err:
            channel.emit("send-string", json.dumps({"type": "auth-result", "ok": False, "error": str(err)}))
            return
        self.auth_in_progress = True
        threading.Thread(
            target=self.authenticate,
            args=(username, password),
            name="appmage-remote-auth",
            daemon=True,
        ).start()

    def authenticate(self, username, password):
        response = {"type": "auth-result", "ok": False, "error": "Authentication failed"}
        try:
            auth_socket = os.path.join(self.descriptor.get("runtimeDir") or "", "auth.sock")
            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            connection.settimeout(45)
            connection.connect(auth_socket)
            request = json.dumps({"username": username, "password": password}, separators=(",", ":")) + "\n"
            connection.sendall(request.encode("utf-8"))
            password = ""
            data = b""
            while b"\n" not in data and len(data) < 64 * 1024:
                chunk = connection.recv(4096)
                if not chunk:
                    break
                data += chunk
            connection.close()
            result = json.loads(data.split(b"\n", 1)[0])
            response = {"type": "auth-result", **result}
        except Exception as err:
            response["error"] = str(err)
        finally:
            self.auth_in_progress = False
        self.loop.call_soon_threadsafe(self.send_auth_response, response)

    def send_auth_response(self, response):
        channel = self.auth_channel
        if channel and channel.get_property("ready-state") == GstWebRTC.WebRTCDataChannelState.OPEN:
            channel.emit("send-string", json.dumps(response))
        return False

    def on_input_message(self, channel, message):
        try:
            payload = json.loads(str(message))
            if not isinstance(payload, dict):
                return
            allowed = {"pointer-motion-absolute", "pointer-motion-relative", "pointer-button", "wheel", "key"}
            if payload.get("type") not in allowed:
                return
            self.send_input(payload)
            sequence = payload.get("inputSequence")
            # Acknowledge every reliable transition and sample high-rate
            # pointer motion. This measures the direct RTC data path without
            # turning acknowledgements into another pointer-rate stream.
            if sequence is not None and (
                payload.get("type") != "pointer-motion-absolute" or int(sequence) % 8 == 0
            ):
                channel.emit("send-string", json.dumps({
                    "type": "input-ack",
                    "inputSequence": sequence,
                    "clientSentAt": payload.get("clientSentAt"),
                }, separators=(",", ":")))
        except Exception as err:
            log(f"input message rejected: {err}")

    def send_input(self, payload):
        socket_path = os.path.join(self.descriptor.get("runtimeDir") or "", "input.sock")
        with self.input_lock:
            if not self.input_socket:
                connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                connection.settimeout(2)
                connection.connect(socket_path)
                connection.settimeout(None)
                shown = captured_monitor()
                if shown:
                    # The pointer stays on the monitor in the picture (remote_input.c).
                    connection.sendall((json.dumps({"type": "pointer-output", "name": shown}) + "\n").encode("utf-8"))
                self.input_socket = connection
            try:
                self.input_socket.sendall((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"))
            except OSError:
                self.input_socket.close()
                self.input_socket = None
                raise

    def on_clipboard_message(self, _channel, message):
        try:
            payload = json.loads(str(message))
            if payload.get("type") != "clipboard-text" or not self.descriptor.get("policy", {}).get("clipboard", True):
                return
            text = str(payload.get("text") or "")
            if len(text.encode("utf-8")) > 1024 * 1024:
                raise ValueError("clipboard payload exceeds 1 MiB")
            subprocess.run(["wl-copy", "--type", "text/plain;charset=utf-8"], input=text, text=True, timeout=5, check=True)
        except Exception as err:
            log(f"clipboard receive failed: {err}")

    def on_clipboard_open(self, _channel):
        if self.clipboard_thread or not self.descriptor.get("policy", {}).get("clipboard", True):
            return
        self.clipboard_stop.clear()
        self.clipboard_thread = threading.Thread(target=self.monitor_clipboard, name="appmage-clipboard", daemon=True)
        self.clipboard_thread.start()

    def monitor_clipboard(self):
        previous = None
        while not self.clipboard_stop.wait(1):
            channel = self.clipboard_channel
            if not channel or channel.get_property("ready-state") != GstWebRTC.WebRTCDataChannelState.OPEN:
                continue
            try:
                result = subprocess.run(
                    ["wl-paste", "--no-newline", "--type", "text"],
                    text=True, capture_output=True, timeout=3, check=False,
                )
                text = result.stdout if result.returncode == 0 else ""
                if text and text != previous and len(text.encode("utf-8")) <= 1024 * 1024:
                    previous = text
                    channel.emit("send-string", json.dumps({"type": "clipboard-text", "text": text}))
            except Exception:
                time.sleep(1)

    def install_sink_buffer_probe(self, element_name, label):
        element = self.pipeline.get_by_name(element_name)
        pad = element.get_static_pad("sink") if element else None
        if not pad:
            log(f"sink buffer probe unavailable label={label} element={element_name}")
            return

        count_holder = {"count": 0}

        def on_buffer(_pad, info):
            if not (info.type & Gst.PadProbeType.BUFFER):
                return Gst.PadProbeReturn.OK
            count_holder["count"] += 1
            count = count_holder["count"]
            if count in {1, 2, 3, 10, 30, 60, 120} or count % 300 == 0:
                buffer = info.get_buffer()
                size = buffer.get_size() if buffer else 0
                pts = buffer.pts if buffer else Gst.CLOCK_TIME_NONE
                log(f"{label} buffer count={count} size={size} pts={pts}")
            return Gst.PadProbeReturn.OK

        pad.add_probe(Gst.PadProbeType.BUFFER, on_buffer)

    def install_buffer_probe(self, element_name, label):
        element = self.pipeline.get_by_name(element_name)
        pad = element.get_static_pad("src") if element else None
        if not pad:
            log(f"buffer probe unavailable label={label} element={element_name}")
            return

        count_holder = {"count": 0}

        def on_buffer(_pad, info):
            if not (info.type & Gst.PadProbeType.BUFFER):
                return Gst.PadProbeReturn.OK
            count_holder["count"] += 1
            count = count_holder["count"]
            if count in {1, 2, 3, 10, 30, 60, 120} or count % 300 == 0:
                buffer = info.get_buffer()
                size = buffer.get_size() if buffer else 0
                pts = buffer.pts if buffer else Gst.CLOCK_TIME_NONE
                log(f"{label} buffer count={count} size={size} pts={pts}")
            return Gst.PadProbeReturn.OK

        pad.add_probe(Gst.PadProbeType.BUFFER, on_buffer)

    def install_rtp_probe(self, element_name, label):
        element = self.pipeline.get_by_name(element_name)
        pad = element.get_static_pad("src") if element else None
        if not pad:
            log(f"rtp probe unavailable label={label} element={element_name}")
            return

        def on_buffer(_pad, info):
            buffer = info.get_buffer() if info.type & Gst.PadProbeType.BUFFER else None
            buffer_list = info.get_buffer_list() if info.type & Gst.PadProbeType.BUFFER_LIST else None
            packet_count = 1 if buffer else (buffer_list.length() if buffer_list else 0)
            if not packet_count:
                return Gst.PadProbeReturn.OK

            if label == "video":
                self.video_rtp_count += packet_count
                count = self.video_rtp_count
            else:
                self.audio_rtp_count += packet_count
                count = self.audio_rtp_count
            if count <= 3 or count in {10, 30, 60, 120} or count % 300 < packet_count:
                size = buffer.get_size() if buffer else sum(
                    buffer_list.get(index).get_size() for index in range(buffer_list.length())
                )
                pts = buffer.pts if buffer else buffer_list.get(0).pts
                kind = "buffer" if buffer else "buffer-list"
                log(f"{label} rtp {kind} count={count} packets={packet_count} size={size} pts={pts}")
            return Gst.PadProbeReturn.OK

        pad.add_probe(Gst.PadProbeType.BUFFER | Gst.PadProbeType.BUFFER_LIST, on_buffer)

    def install_caps_probe(self, element_name, label):
        element = self.pipeline.get_by_name(element_name)
        pad = element.get_static_pad("src") if element else None
        if not pad:
            log(f"caps probe unavailable label={label} element={element_name}")
            return

        seen_caps = {"value": None}

        def on_event(_pad, info):
            event = info.get_event()
            if not event or event.type != Gst.EventType.CAPS:
                return Gst.PadProbeReturn.OK
            caps = event.parse_caps()
            caps_text = caps.to_string() if caps else ""
            if caps_text and caps_text != seen_caps["value"]:
                seen_caps["value"] = caps_text
                log(f"{label} caps={caps_text}")
            return Gst.PadProbeReturn.OK

        pad.add_probe(Gst.PadProbeType.EVENT_DOWNSTREAM, on_event)

    def start_bus_monitor(self):
        self.bus_stop.clear()
        pipeline = self.pipeline
        bus = pipeline.get_bus()

        def monitor():
            mask = (
                Gst.MessageType.ERROR
                | Gst.MessageType.WARNING
                | Gst.MessageType.STATE_CHANGED
                | Gst.MessageType.QOS
                | Gst.MessageType.LATENCY
            )
            while not self.bus_stop.is_set():
                msg = bus.timed_pop_filtered(Gst.SECOND, mask)
                if not msg:
                    continue
                src_name = msg.src.get_name() if msg.src else "unknown"
                if msg.type == Gst.MessageType.ERROR:
                    err, debug = msg.parse_error()
                    log(f"gst error src={src_name} error={err.message} debug={debug or ''}")
                    # Do not leave a failed pipeline registered as a healthy
                    # worker. Closing signaling unwinds run(), sets the
                    # pipeline to NULL, and closes the portal session before
                    # systemd applies its bounded restart policy.
                    if self.loop and self.ws:
                        asyncio.run_coroutine_threadsafe(
                            self.ws.close(code=1011, reason="media pipeline failed"),
                            self.loop,
                        )
                    return
                elif msg.type == Gst.MessageType.WARNING:
                    err, debug = msg.parse_warning()
                    log(f"gst warning src={src_name} warning={err.message} debug={debug or ''}")
                elif msg.type == Gst.MessageType.STATE_CHANGED and msg.src in (pipeline, self.webrtc):
                    old, new, pending = msg.parse_state_changed()
                    log(f"gst state src={src_name} {old.value_nick}->{new.value_nick} pending={pending.value_nick}")
                elif msg.type == Gst.MessageType.LATENCY:
                    log(f"gst latency src={src_name}")
                    pipeline.recalculate_latency()

        self.bus_thread = threading.Thread(target=monitor, name="appmage-remote-gst-bus", daemon=True)
        self.bus_thread.start()

    def on_ice_candidate(self, _element, mlineindex, candidate):
        log(f"local ICE candidate mline={mlineindex} candidate={candidate}")
        asyncio.run_coroutine_threadsafe(
            self.send({
                "type": "ice-candidate",
                "candidate": {"candidate": candidate, "sdpMLineIndex": mlineindex},
            }),
            self.loop,
        )

    async def handle_offer(self, signal_payload):
        log("offer received")
        if not self.pipeline:
            await asyncio.to_thread(self.setup_pipeline)
        sdp_text = signal_payload.get("sdp")
        self.log_sdp_summary("offer", sdp_text)
        res, sdp = GstSdp.SDPMessage.new()
        if res != GstSdp.SDPResult.OK:
            raise RuntimeError("failed to allocate SDP message")
        res = GstSdp.sdp_message_parse_buffer(sdp_text.encode("utf-8"), sdp)
        if res != GstSdp.SDPResult.OK:
            raise RuntimeError(f"failed to parse offer SDP: {res}")
        offer = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp)
        promise = Gst.Promise.new()
        self.webrtc.emit("set-remote-description", offer, promise)
        result = promise.wait()
        if result != Gst.PromiseResult.REPLIED:
            raise RuntimeError(f"set-remote-description failed result={result.value_nick}")

        answer_promise = Gst.Promise.new_with_change_func(self.on_answer_created, None)
        self.webrtc.emit("create-answer", None, answer_promise)
        log("create-answer requested")

    def on_answer_created(self, promise, _data):
        log("answer created")
        reply = promise.get_reply()
        answer = reply.get_value("answer")
        local_promise = Gst.Promise.new()
        self.webrtc.emit("set-local-description", answer, local_promise)
        local_promise.interrupt()
        text = answer.sdp.as_text()
        self.log_sdp_summary("answer", text)
        asyncio.run_coroutine_threadsafe(
            self.send({"type": "answer", "sdp": text}),
            self.loop,
        )
        log("answer sent")

    def log_sdp_summary(self, label, sdp_text):
        lines = []
        for line in (sdp_text or "").splitlines():
            if line.startswith(("m=", "a=mid:", "a=send", "a=recv", "a=inactive", "a=rtpmap:")):
                lines.append(line)
        log(f"{label} sdp summary: {' | '.join(lines[:40])}")

    async def handle_signal(self, frame):
        signal_payload = frame.get("signal") or frame
        typ = signal_payload.get("type")
        if typ != "input":
            log(f"signal received type={typ}")
        if typ == "offer":
            await self.handle_offer(signal_payload)
        elif typ == "ice-candidate" and self.webrtc:
            cand = signal_payload.get("candidate") or {}
            candidate = cand.get("candidate")
            mline = int(cand.get("sdpMLineIndex") or 0)
            if candidate:
                log(f"remote ICE candidate mline={mline} candidate={candidate}")
                self.webrtc.emit("add-ice-candidate", mline, candidate)
        elif typ == "display-target":
            target = signal_payload.get("displayTarget") or {}
            self.descriptor["displayTarget"] = target
            self.apply_display_target(target)
        elif typ == "browser-disconnected":
            log("browser disconnected; resetting media and waiting for reconnect")
            self.stop()
            await self.send({
                "type": "worker-ready",
                "sessionId": self.descriptor["sessionId"],
                "capabilities": {
                    "signaling": True,
                    "media": "gstreamer-pipewire-webrtc",
                    "video": self.video_codec,
                    "audio": "opus",
                    "displayTarget": self.descriptor.get("displayTarget"),
                    "login": self.descriptor.get("loginState") == "awaiting-credentials",
                    # appmage-remote-inputd takes pointer-motion-relative.
                    "relativePointer": True,
                },
            })
        return True

    async def run(self):
        Gst.init(None)
        self.loop = asyncio.get_running_loop()
        url = self.signaling_url()
        log(f"connecting signaling {url.split('?')[0]}")
        async with websockets.connect(url, max_size=8 * 1024 * 1024) as ws:
            self.ws = ws
            log("signaling connected")
            await self.send({
                "type": "worker-ready",
                "sessionId": self.descriptor["sessionId"],
                "capabilities": {
                    "signaling": True,
                    "media": "gstreamer-pipewire-webrtc",
                    "video": self.video_codec,
                    "audio": "opus",
                    "displayTarget": self.descriptor.get("displayTarget"),
                    "login": self.descriptor.get("loginState") == "awaiting-credentials",
                    # appmage-remote-inputd takes pointer-motion-relative.
                    "relativePointer": True,
                },
            })
            log("worker-ready sent")
            async for message in ws:
                try:
                    keep_running = await self.handle_signal(json.loads(message))
                    if keep_running is False:
                        break
                except Exception as err:
                    log(f"signal handling failed: {err}")
                    await self.send({"type": "error", "message": str(err)})
                    break
            # A session worker is expected to live until systemd explicitly
            # stops its unit.  Treat a signaling peer disappearing as a
            # transient failure so systemd reconnects the worker instead of
            # leaving an apparently successful but permanently dead session.
            raise ConnectionError("signaling connection closed unexpectedly")

    def stop(self):
        self.clipboard_stop.set()
        if self.input_socket:
            with contextlib.suppress(OSError):
                self.input_socket.close()
            self.input_socket = None
        if self.pipeline:
            self.bus_stop.set()
            self.pipeline.set_state(Gst.State.NULL)
            self.pipeline = None
        if self.bus_thread:
            self.bus_thread.join(timeout=1)
            self.bus_thread = None
        if self.portal and self.portal_session:
            try:
                self.portal.close_session(self.portal_session)
            except Exception as err:
                log(f"portal session close failed: {err}")
            finally:
                self.portal_session = None
                self.portal = None


def load_descriptor(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


async def amain():
    global LOG_FILE
    parser = argparse.ArgumentParser()
    parser.add_argument("--session-id")
    parser.add_argument("--descriptor")
    args = parser.parse_args()
    descriptor_path = args.descriptor or f"/run/appmage/remote-sessions/{args.session_id}/descriptor.json"
    descriptor = load_descriptor(descriptor_path)
    LOG_FILE = os.path.join(descriptor.get("runtimeDir") or os.path.dirname(descriptor_path), "worker.log")
    log(f"worker starting session={descriptor.get('sessionId')}")
    worker = WebRtcWorker(descriptor)
    loop = asyncio.get_running_loop()

    stop_event = asyncio.Event()

    def request_stop():
        worker.stop()
        stop_event.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, request_stop)

    run_task = asyncio.create_task(worker.run())
    stop_task = asyncio.create_task(stop_event.wait())
    try:
        done, pending = await asyncio.wait(
            {run_task, stop_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        if stop_task in done and not run_task.done():
            run_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await run_task
        else:
            await run_task
        for task in pending:
            task.cancel()
    finally:
        worker.stop()


if __name__ == "__main__":
    try:
        asyncio.run(amain())
    except Exception as exc:
        log(f"fatal: {exc}")
        sys.exit(1)
