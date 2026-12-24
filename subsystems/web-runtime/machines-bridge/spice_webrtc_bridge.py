#!/usr/bin/env python3
"""
SPICE to WebRTC Bridge Prototype for AppMageOS Machines and /try.

Connects directly to an Incus VM's local SPICE socket (/run/incus/<instance>/qemu.spice),
captures graphical display frames, encodes them via GStreamer (VP8),
and streams them over WebRTC with bi-directional keyboard and mouse input.
"""

import argparse
import asyncio
import ctypes
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler

from signaling_socket import SignalingServer

import gi
gi.require_version("GLib", "2.0")
gi.require_version("GObject", "2.0")
gi.require_version("Gst", "1.0")
gi.require_version("GstApp", "1.0")
gi.require_version("GstSdp", "1.0")
gi.require_version("GstWebRTC", "1.0")
gi.require_version("SpiceClientGLib", "2.0")
from gi.repository import GLib, GObject, Gst, GstApp, GstSdp, GstWebRTC, SpiceClientGLib

Gst.init(None)

class SpiceWebRTCBridge:
    def __init__(self, spice_socket, signaling_socket, width=1280, height=800, fps=30, bitrate=2500000):
        self.spice_socket = spice_socket
        self.signaling_socket = signaling_socket
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrate = bitrate

        self.session = None
        self.display_channel = None
        self.inputs_channel = None
        self.main_channel = None

        self.pipeline = None
        self.appsrc = None
        self.webrtc = None

        self.fb_ptr = None
        self.fb_width = width
        self.fb_height = height
        self.fb_stride = width * 4
        self.fb_size = self.fb_stride * self.fb_height

        self.frame_number = 0
        self.running = True
        self.server_candidates = []
        self.glib_loop = None

    def start(self):
        print(f"[Bridge] Starting SPICE-to-WebRTC Bridge...", flush=True)
        print(f"[Bridge] Target SPICE socket: {self.spice_socket}", flush=True)
        print(f"[Bridge] Signaling socket: {self.signaling_socket}", flush=True)
        print(f"[Bridge] Resolution: {self.width}x{self.height} @ {self.fps}fps (bitrate: {self.bitrate} bps)", flush=True)

        # Start HTTP Server thread
        http_thread = threading.Thread(target=self._run_http_server, daemon=True)
        http_thread.start()

        # Start GStreamer WebRTC Pipeline
        self._build_pipeline()

        # Start SPICE Client
        self._connect_spice()

        # Start Frame Emitter thread
        emitter_thread = threading.Thread(target=self._frame_emitter_loop, daemon=True)
        emitter_thread.start()

        # Run GLib main loop
        self.glib_loop = GLib.MainLoop()
        try:
            self.glib_loop.run()
        except KeyboardInterrupt:
            print("[Bridge] Stopping...", flush=True)
        finally:
            self.running = False
            if self.pipeline:
                self.pipeline.set_state(Gst.State.NULL)

    def _connect_spice(self):
        self.session = SpiceClientGLib.Session()
        self.session.set_property("unix-path", self.spice_socket)

        def on_channel_new(_session, ch):
            ch_type = type(ch).__name__
            if isinstance(ch, SpiceClientGLib.UsbredirChannel):
                return
            if isinstance(ch, SpiceClientGLib.DisplayChannel):
                print(f"[Bridge] DisplayChannel attached.", flush=True)
                self.display_channel = ch
                GObject.Object.connect(ch, "display-primary-create", self._on_primary_create)
                GObject.Object.connect(ch, "display-primary-destroy", self._on_primary_destroy)
                GObject.Object.connect(ch, "display-invalidate", self._on_invalidate)
                GObject.Object.connect(ch, "gl-draw", self._on_gl_draw)
            elif isinstance(ch, SpiceClientGLib.InputsChannel):
                print(f"[Bridge] InputsChannel attached.", flush=True)
                self.inputs_channel = ch
            elif isinstance(ch, SpiceClientGLib.MainChannel):
                print(f"[Bridge] MainChannel attached.", flush=True)
                self.main_channel = ch

            ret = ch.connect()
            print(f"[Bridge] {ch_type}.connect() -> {ret}", flush=True)

        GObject.Object.connect(self.session, "channel-new", on_channel_new)
        connected = self.session.connect()
        print(f"[Bridge] SpiceSession.connect() -> {connected}", flush=True)

    def _on_primary_create(self, _ch, fmt, w, h, stride, _shmid, imgdata):
        print(f"[Bridge] Framebuffer primary surface created: {w}x{h} stride={stride} fmt={fmt}", flush=True)
        self.fb_ptr = imgdata
        self.fb_width = w
        self.fb_height = h
        self.fb_stride = stride
        self.fb_size = stride * h
        if self.appsrc and (w != self.width or h != self.height):
            self.width = w
            self.height = h
            caps_str = f"video/x-raw,format=BGRx,width={w},height={h},framerate={self.fps}/1"
            caps = Gst.Caps.from_string(caps_str)
            self.appsrc.set_property("caps", caps)
            print(f"[Bridge] Updated appsrc caps to {w}x{h}", flush=True)

    def _on_primary_destroy(self, _ch):
        print(f"[Bridge] Primary surface destroyed", flush=True)
        self.fb_ptr = None

    def _on_invalidate(self, _ch, x, y, w, h):
        pass

    def _on_gl_draw(self, ch, x, y, w, h):
        try:
            ch.gl_draw_done()
        except Exception:
            pass

    def _build_pipeline(self):
        desc = f"""
        appsrc name=vsrc is-live=true format=time emit-signals=false
          caps="video/x-raw,format=BGRx,width={self.width},height={self.height},framerate={self.fps}/1"
          ! queue max-size-buffers=2 leaky=downstream
          ! videoconvert
          ! vp8enc name=videoenc deadline=1 cpu-used=8 target-bitrate={self.bitrate} keyframe-max-dist={self.fps * 2}
          ! rtpvp8pay pt=96 mtu=1200
          ! queue max-size-buffers=2 leaky=downstream
          ! application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000
          ! webrtcbin name=webrtc bundle-policy=max-bundle
        """
        self.pipeline = Gst.parse_launch(desc)
        self.appsrc = self.pipeline.get_by_name("vsrc")
        self.webrtc = self.pipeline.get_by_name("webrtc")

        self.webrtc.connect("on-ice-candidate", self._on_ice_candidate)
        self.webrtc.connect("on-data-channel", self._on_data_channel)

        self.pipeline.set_state(Gst.State.PLAYING)
        print("[Bridge] GStreamer webrtcbin pipeline active and playing.", flush=True)

    def _frame_emitter_loop(self):
        frame_duration = 1.0 / self.fps
        gst_duration = int(Gst.SECOND * frame_duration)
        blank_frame = bytes(self.fb_size)

        while self.running:
            start = time.time()
            if self.appsrc:
                if self.fb_ptr:
                    raw_bytes = ctypes.string_at(self.fb_ptr, self.fb_size)
                else:
                    raw_bytes = blank_frame

                buf = Gst.Buffer.new_wrapped(raw_bytes)
                buf.pts = self.frame_number * gst_duration
                buf.dts = buf.pts
                buf.duration = gst_duration
                self.frame_number += 1

                self.appsrc.emit("push-buffer", buf)

            elapsed = time.time() - start
            sleep_time = max(0, frame_duration - elapsed)
            time.sleep(sleep_time)

    def _on_ice_candidate(self, _webrtc, mline, candidate):
        print(f"[Bridge] Local ICE Candidate generated: mline={mline}")
        self.server_candidates.append({"candidate": candidate, "sdpMLineIndex": mline})

    def _on_data_channel(self, _webrtc, channel):
        label = channel.get_property("label")
        print(f"[Bridge] DataChannel opened: {label}")
        channel.connect("on-message-string", self._on_input_message)

    def _on_input_message(self, _channel, message_str):
        if not self.inputs_channel:
            return
        try:
            msg = json.loads(message_str)
            mtype = msg.get("type")
            if mtype == "pointer":
                x = int(msg.get("x", 0))
                y = int(msg.get("y", 0))
                buttons = int(msg.get("buttons", 0))
                self.inputs_channel.position(x, y, 0, buttons)
            elif mtype == "button":
                btn = int(msg.get("button", 1))
                down = bool(msg.get("down", False))
                if down:
                    self.inputs_channel.button_press(btn, 0)
                else:
                    self.inputs_channel.button_release(btn, 0)
            elif mtype == "key":
                keyval = int(msg.get("keyval", 0))
                down = bool(msg.get("down", False))
                if down:
                    self.inputs_channel.key_press(keyval)
                else:
                    self.inputs_channel.key_release(keyval)
        except Exception as e:
            print(f"[Bridge] Input parse error: {e}")

    def handle_offer(self, sdp_text):
        done_evt = threading.Event()
        answer_holder = {}

        def _do_negotiate():
            print(f"[Bridge] _do_negotiate started, parsing SDP offer ({len(sdp_text)} bytes)", flush=True)
            res, sdp = GstSdp.SDPMessage.new()
            GstSdp.sdp_message_parse_buffer(sdp_text.encode("utf-8"), sdp)
            offer = GstWebRTC.WebRTCSessionDescription.new(GstWebRTC.WebRTCSDPType.OFFER, sdp)

            def on_answer_created(p, _d):
                print("[Bridge] on_answer_created callback invoked", flush=True)
                reply = p.get_reply()
                if reply:
                    print(f"[Bridge] on_answer_created reply structure: {reply.to_string()}", flush=True)
                    ans = reply.get_value("answer")
                    if ans:
                        self.webrtc.emit("set-local-description", ans, Gst.Promise.new())
                        answer_holder["sdp"] = ans.sdp.as_text()
                        print(f"[Bridge] WebRTC SDP Answer generated ({len(answer_holder['sdp'])} bytes)", flush=True)
                    else:
                        print(f"[Bridge] ans is None", flush=True)
                else:
                    print(f"[Bridge] reply is None", flush=True)
                done_evt.set()

            def on_remote_set(_p, _d):
                print("[Bridge] on_remote_set callback invoked, requesting create-answer", flush=True)
                ans_promise = Gst.Promise.new_with_change_func(on_answer_created, None)
                self.webrtc.emit("create-answer", None, ans_promise)

            print("[Bridge] Emitting set-remote-description", flush=True)
            remote_promise = Gst.Promise.new_with_change_func(on_remote_set, None)
            self.webrtc.emit("set-remote-description", offer, remote_promise)
            return False

        GLib.idle_add(_do_negotiate)
        done_evt.wait(timeout=5.0)
        return answer_holder.get("sdp", "")

    def add_remote_candidate(self, candidate, mline):
        def _do_add():
            if self.webrtc:
                self.webrtc.emit("add-ice-candidate", mline, candidate)
            return False
        GLib.idle_add(_do_add)

    def _run_http_server(self):
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/candidates":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    cands = list(bridge.server_candidates)
                    bridge.server_candidates.clear()
                    self.wfile.write(json.dumps(cands).encode("utf-8"))
                elif self.path == "/health":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"status":"ok"}')
                else:
                    self.send_response(404)
                    self.end_headers()

            def do_POST(self):
                content_len = int(self.headers.get("Content-Length", 0))
                post_body = self.rfile.read(content_len).decode("utf-8")
                payload = json.loads(post_body) if post_body else {}

                if self.path == "/offer":
                    offer_sdp = payload.get("sdp", "")
                    answer_sdp = bridge.handle_offer(offer_sdp)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"sdp": answer_sdp}).encode("utf-8"))
                elif self.path == "/candidate":
                    candidate = payload.get("candidate", "")
                    mline = int(payload.get("sdpMLineIndex", 0))
                    bridge.add_remote_candidate(candidate, mline)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"status":"ok"}')
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, format, *args):
                pass

        server = SignalingServer(self.signaling_socket, Handler)
        print(f"[Bridge] Signaling on {self.signaling_socket}", flush=True)
        server.serve_forever()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SPICE to WebRTC Bridge Prototype")
    parser.add_argument("--spice-socket", default="/run/incus/appmageos-vm/qemu.spice", help="Path to SPICE Unix socket")
    parser.add_argument("--signaling-socket", required=True, help="Unix socket for signaling, private to the account")
    parser.add_argument("--fps", type=int, default=30, help="Framerate")
    parser.add_argument("--bitrate", type=int, default=2500000, help="VP8 target bitrate in bps")
    args = parser.parse_args()

    bridge = SpiceWebRTCBridge(
        spice_socket=args.spice_socket,
        signaling_socket=args.signaling_socket,
        fps=args.fps,
        bitrate=args.bitrate
    )
    bridge.start()
