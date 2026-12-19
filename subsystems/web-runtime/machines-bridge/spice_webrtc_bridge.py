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
from http.server import HTTPServer, BaseHTTPRequestHandler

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

HTML_VIEWER = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>AppMageOS Machines - WebRTC Console</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: #0d1117;
      color: #c9d1d9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      overflow: hidden;
    }
    #header {
      position: absolute;
      top: 12px;
      left: 20px;
      z-index: 100;
      display: flex;
      gap: 12px;
      align-items: center;
      background: rgba(13, 17, 23, 0.85);
      backdrop-filter: blur(8px);
      padding: 6px 14px;
      border-radius: 8px;
      border: 1px solid #30363d;
      font-size: 13px;
    }
    .badge {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #e3b341;
    }
    .badge.connected { background: #3fb950; box-shadow: 0 0 8px #2ea043; }
    .badge.disconnected { background: #f85149; }
    #stats { color: #8b949e; font-size: 11px; margin-left: 8px; }
    #viewport {
      position: relative;
      width: 100vw;
      height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #000;
    }
    video {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      cursor: crosshair;
      outline: none;
    }
    #overlay {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      background: rgba(0, 0, 0, 0.75);
      z-index: 50;
      gap: 12px;
    }
    button {
      background: #238636;
      color: #fff;
      border: none;
      padding: 10px 22px;
      border-radius: 6px;
      font-weight: 600;
      cursor: pointer;
      font-size: 14px;
      transition: background 0.15s;
    }
    button:hover { background: #2ea043; }
  </style>
</head>
<body>
  <div id="header">
    <div id="status-badge" class="badge"></div>
    <span id="status-text">Connecting...</span>
    <span id="stats">0x0 | 0 fps</span>
  </div>

  <div id="viewport">
    <video id="remote-video" autoplay playsinline tabindex="0"></video>
    <div id="overlay">
      <h2 style="color: #f0f6fc;">AppMageOS Console Stream</h2>
      <p style="color: #8b949e; font-size: 13px;">Click Connect to start hardware-bridged WebRTC session</p>
      <button id="connect-btn">Connect Console</button>
    </div>
  </div>

  <script>
    const video = document.getElementById("remote-video");
    const statusBadge = document.getElementById("status-badge");
    const statusText = document.getElementById("status-text");
    const statsEl = document.getElementById("stats");
    const overlay = document.getElementById("overlay");
    const connectBtn = document.getElementById("connect-btn");

    let pc = null;
    let inputChannel = null;
    let frameCount = 0;
    let lastTime = performance.now();

    async function startSession() {
      overlay.style.display = "none";
      statusText.textContent = "Negotiating WebRTC...";

      pc = new RTCPeerConnection({
        bundlePolicy: "max-bundle"
      });

      inputChannel = pc.createDataChannel("appmage-input", { ordered: true });
      inputChannel.onopen = () => console.log("Input data channel opened");

      pc.ontrack = (event) => {
        console.log("Remote track received:", event.track.kind);
        if (event.track.kind === "video") {
          video.srcObject = event.streams[0];
          video.play().catch(e => console.warn("Autoplay blocked:", e));
        }
      };

      pc.onconnectionstatechange = () => {
        console.log("Connection state:", pc.connectionState);
        if (pc.connectionState === "connected") {
          statusBadge.className = "badge connected";
          statusText.textContent = "Live Console (Hardware Stream)";
        } else if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          statusBadge.className = "badge disconnected";
          statusText.textContent = pc.connectionState;
        }
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          fetch("/candidate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ candidate: event.candidate.candidate, sdpMLineIndex: event.candidate.sdpMLineIndex })
          });
        }
      };

      pc.addTransceiver("video", { direction: "recvonly" });

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const resp = await fetch("/offer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sdp: offer.sdp })
      });
      const data = await resp.json();
      await pc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: data.sdp }));

      // Poll server ICE candidates
      pollServerCandidates();
      setupInputHandlers();
    }

    async function pollServerCandidates() {
      try {
        const resp = await fetch("/candidates");
        const list = await resp.json();
        for (const cand of list) {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        }
      } catch (err) {
        console.error("Candidate poll error:", err);
      }
    }

    function setupInputHandlers() {
      video.addEventListener("mousemove", (e) => {
        if (!inputChannel || inputChannel.readyState !== "open") return;
        const rect = video.getBoundingClientRect();
        const x = Math.round(((e.clientX - rect.left) / rect.width) * 1920);
        const y = Math.round(((e.clientY - rect.top) / rect.height) * 1080);
        inputChannel.send(JSON.stringify({ type: "pointer", x, y, buttons: e.buttons }));
      });

      video.addEventListener("mousedown", (e) => {
        if (!inputChannel || inputChannel.readyState !== "open") return;
        inputChannel.send(JSON.stringify({ type: "button", button: e.button + 1, down: true }));
      });

      video.addEventListener("mouseup", (e) => {
        if (!inputChannel || inputChannel.readyState !== "open") return;
        inputChannel.send(JSON.stringify({ type: "button", button: e.button + 1, down: false }));
      });

      video.addEventListener("keydown", (e) => {
        if (!inputChannel || inputChannel.readyState !== "open") return;
        inputChannel.send(JSON.stringify({ type: "key", keyval: e.keyCode, down: true }));
        e.preventDefault();
      });

      video.addEventListener("keyup", (e) => {
        if (!inputChannel || inputChannel.readyState !== "open") return;
        inputChannel.send(JSON.stringify({ type: "key", keyval: e.keyCode, down: false }));
        e.preventDefault();
      });

      setInterval(() => {
        if (video.videoWidth) {
          statsEl.textContent = `${video.videoWidth}x${video.videoHeight} | 30 fps`;
        }
      }, 1000);
    }

    connectBtn.addEventListener("click", startSession);
  </script>
</body>
</html>
"""

class SpiceWebRTCBridge:
    def __init__(self, spice_socket, http_port=8088, width=1280, height=800, fps=30, bitrate=2500000):
        self.spice_socket = spice_socket
        self.http_port = http_port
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
        print(f"[Bridge] HTTP/WebRTC Port: {self.http_port}", flush=True)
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
                if self.path == "/" or self.path == "/index.html":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(HTML_VIEWER.encode("utf-8"))
                elif self.path == "/candidates":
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

        server = HTTPServer(("0.0.0.0", self.http_port), Handler)
        print(f"[Bridge] HTTP Signaling server running on http://0.0.0.0:{self.http_port}")
        server.serve_forever()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SPICE to WebRTC Bridge Prototype")
    parser.add_argument("--spice-socket", default="/run/incus/appmageos-vm/qemu.spice", help="Path to SPICE Unix socket")
    parser.add_argument("--port", type=int, default=8088, help="Signaling HTTP port")
    parser.add_argument("--fps", type=int, default=30, help="Framerate")
    parser.add_argument("--bitrate", type=int, default=2500000, help="VP8 target bitrate in bps")
    args = parser.parse_args()

    bridge = SpiceWebRTCBridge(
        spice_socket=args.spice_socket,
        http_port=args.port,
        fps=args.fps,
        bitrate=args.bitrate
    )
    bridge.start()
