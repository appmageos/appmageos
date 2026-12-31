use std::sync::Arc;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, Mutex, RwLock};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, AUTHORIZATION};
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, error, info, warn};

use crate::control::protocol::DisplayTarget;
use crate::session::capabilities::SourceCapabilities;
use crate::session::state::SessionState;
use crate::source::captures::CaptureError;
use crate::source::monitors::{self, Change, View};
use crate::source::traits::StreamSource;
use crate::webrtc::transport::{end_session, WebRtcTransport, EXIT_MEDIA_FAILED, START_TIMEOUT};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IceCandidateObject {
    pub candidate: String,
    #[serde(rename = "sdpMLineIndex", default, skip_serializing_if = "Option::is_none")]
    pub sdp_m_line_index: Option<u32>,
    #[serde(rename = "sdpMid", default, skip_serializing_if = "Option::is_none")]
    pub sdp_mid: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SignalingMessage {
    #[serde(rename = "worker-ready")]
    WorkerReady {
        #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        capabilities: serde_json::Value,
        version: String,
    },
    #[serde(rename = "offer")]
    Offer {
        sdp: String,
    },
    #[serde(rename = "answer")]
    Answer {
        sdp: String,
    },
    #[serde(rename = "ice-candidate")]
    IceCandidate {
        candidate: IceCandidateObject,
    },
    #[serde(rename = "display-target")]
    DisplayTarget {
        width: u32,
        height: u32,
        #[serde(default = "default_dpr")]
        dpr: f64,
    },
    #[serde(rename = "disconnect")]
    Disconnect {
        #[serde(default)]
        reason: Option<String>,
    },
    /// Capture or encoding could not start; the worker exits for a fresh one (2026-12-04).
    #[serde(rename = "media-failed")]
    MediaFailed {
        reason: String,
    },
    /// The monitor being shown is gone ("unplugged") or has another shape ("reshaped"). This
    /// worker ends and the next one shows the monitor that is the main one by then.
    #[serde(rename = "monitor-changed")]
    MonitorChanged {
        monitor: String,
        reason: String,
    },
    /// The monitors of this computer, after `worker-ready` and whenever they or the view change.
    #[serde(rename = "monitors")]
    Monitors {
        list: serde_json::Value,
        /// Name of the monitor shown; null while all are.
        shown: Option<String>,
        all: bool,
        following: bool,
    },
    /// Answer to `view-monitor`.
    #[serde(rename = "view-monitor-result")]
    ViewMonitorResult {
        ok: bool,
        shown: Option<String>,
        all: bool,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        code: String,
    },
    /// Answer to `stream-pause`: whether the video is off now.
    #[serde(rename = "stream-paused")]
    StreamPaused {
        paused: bool,
    },
    /// The phone camera's state on this machine: asking, live, denied, stopped.
    #[serde(rename = "camera-state")]
    CameraState {
        state: String,
        #[serde(default)]
        reason: String,
        /// With "denied": CAMERA_NOT_ALLOWED, CAMERA_QUESTION_NOT_SHOWN, CAMERA_ALREADY_ASKING, CAMERA_FAILED.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        code: String,
    },
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "pong")]
    Pong,
}

fn default_dpr() -> f64 {
    1.0
}

/// Proxies on the way to the portal cut a connection on which nothing was said for about two minutes, and a session says
/// nothing here while its video runs directly between the two computers.
const PING_EVERY: std::time::Duration = std::time::Duration::from_secs(20);
/// How often the monitor in use is asked for while the viewer follows it.
const FOLLOW_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

async fn next_change(watch: &mut Option<mpsc::Receiver<Change>>) -> Option<Change> {
    match watch {
        Some(watch) => watch.recv().await,
        None => None,
    }
}

pub struct SignalingClient {
    url: String,
    token: String,
    session_id: String,
    capabilities: SourceCapabilities,
    transport: WebRtcTransport,
    state: Arc<RwLock<SessionState>>,
    source: Arc<Mutex<Box<dyn StreamSource>>>,
    /// The viewer that asked for no video has left: the next one starts with video.
    pause_is_over: bool,
    replies: Option<mpsc::Sender<SignalingMessage>>,
    monitor_watch: Option<mpsc::Receiver<Change>>,
    /// The view goes with the monitor in use.
    following: bool,
    /// A monitor that could not be shown: following does not try it again and again.
    refused: Option<String>,
}

/// What `view-monitor` asks for; None when it makes no sense.
#[derive(Debug, PartialEq)]
enum Wish {
    Follow,
    Show(View),
}

fn wish(message: &serde_json::Value) -> Option<Wish> {
    let is = |key: &str| message.get(key).and_then(|v| v.as_bool()) == Some(true);
    if is("follow") {
        Some(Wish::Follow)
    } else if is("all") {
        Some(Wish::Show(View::All))
    } else {
        message.get("name").and_then(|v| v.as_str()).filter(|name| !name.is_empty()).map(|name| Wish::Show(View::Named(name.into())))
    }
}

impl SignalingClient {
    pub fn new(
        url: String,
        token: String,
        session_id: String,
        capabilities: SourceCapabilities,
        transport: WebRtcTransport,
        state: Arc<RwLock<SessionState>>,
        source: Arc<Mutex<Box<dyn StreamSource>>>,
    ) -> Self {
        Self {
            url,
            token,
            session_id,
            capabilities,
            transport,
            state,
            source,
            pause_is_over: false,
            replies: None,
            monitor_watch: None,
            following: false,
            refused: None,
        }
    }

    pub async fn run(&mut self) -> Result<(), String> {
        info!(sessionId = %self.session_id, "Connecting to WebSocket signaling");

        use_tls_provider();
        let (ws_stream, _) = connect_async(relay_request(&self.url, &self.token)?)
            .await
            .map_err(|e| format!("WebSocket connection failed: {}", e))?;

        let (mut write, mut read) = ws_stream.split();

        let (source_type, gestures, monitor, choice) = {
            let mut source = self.source.lock().await;
            self.monitor_watch = source.take_monitor_watch();
            (source.source_type().to_string(), source.takes_gestures().await, source.monitor(), source.monitor_choice())
        };
        let relative_pointer = source_type != "spice";
        // Only these sources pass input on to appmage-remote-inputd.
        let touchpad = matches!(source_type.as_str(), "shadow" | "input");
        let input_only = source_type == "input";
        let camera_in = crate::camera::ingress_supported(&source_type);
        // 1. Send worker-ready matching OSPortal expected structure
        let ready_msg = serde_json::json!({
            "type": "worker-ready",
            "sessionId": self.session_id,
            "capabilities": {
                "signaling": true,
                "media": "gstreamer-pipewire-webrtc",
                "video": if input_only { serde_json::json!(false) } else { serde_json::json!("vp8") },
                "audio": if input_only { serde_json::json!(false) } else { serde_json::json!("opus") },
                "cursor": false,
                "audioIn": self.capabilities.audio_in,
                "keyboard": true,
                "pointer": true,
                "clipboard": !input_only,
                "login": self.capabilities.login,
                // appmage-remote-inputd takes relative motion (MageLink touchpad);
                // a phone camera becomes a PipeWire camera after the person here allows it.
                "relativePointer": relative_pointer,
                "relativeTotals": touchpad,
                "fingerScroll": touchpad,
                "gestures": gestures,
                "cameraIn": camera_in,
                // `stream-pause` is understood, also before the first offer.
                "streamPause": true,
                // The name of the monitor shown; null for a VM or before signing in.
                "monitor": monitor,
                // `view-monitor` is understood, and `monitors` tells what there is to choose.
                "monitorChoice": choice
            }
        });
        write
            .send(Message::Text(ready_msg.to_string()))
            .await
            .map_err(|e| format!("Failed to send worker-ready: {}", e))?;

        info!(sessionId = %self.session_id, "Sent worker-ready with capabilities: {:?}", self.capabilities);

        // Channel for outgoing signaling messages from WebRtcTransport (answer, ice candidates)
        let (out_tx, mut out_rx) = mpsc::channel::<SignalingMessage>(64);
        self.replies = Some(out_tx.clone());
        self.transport.set_signaling_sender(out_tx).await;

        // The sound source connects to its server here, which blocks for as long as that server is stuck. In a task of
        // its own, because the wait holds its thread.
        let transport = self.transport.clone();
        let started = tokio::time::timeout(START_TIMEOUT, tokio::spawn(async move { transport.initialize_pipeline().await })).await;
        let failure = match started {
            Ok(Ok(Ok(()))) => None,
            Ok(Ok(Err(e))) => Some(e),
            Ok(Err(e)) => Some(format!("start task failed: {e}")),
            Err(_) => Some(format!("the media did not get ready within {} s", START_TIMEOUT.as_secs())),
        };
        if let Some(reason) = failure {
            error!(sessionId = %self.session_id, reason = %reason, "Media could not start; reporting to the viewer and exiting for a fresh worker");
            if let Ok(json) = serde_json::to_string(&SignalingMessage::MediaFailed { reason: reason.clone() }) {
                let _ = write.send(Message::Text(json)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            end_session(&self.transport.fatal_signal(), EXIT_MEDIA_FAILED);
            return Err(reason);
        }

        self.tell_monitors().await;

        // Signaling message pump
        let fatal = self.transport.fatal_signal();
        let mut ping = tokio::time::interval(PING_EVERY);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut follow = tokio::time::interval(FOLLOW_EVERY);
        follow.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = ping.tick() => {
                    if let Err(e) = write.send(Message::Ping(Vec::new())).await {
                        error!(sessionId = %self.session_id, "Failed to send WebSocket ping: {}", e);
                        break;
                    }
                }
                // A fatal media error in the shared daemon ends this session only.
                _ = fatal.notified() => {
                    return Err("media failed; session ended".to_string());
                }
                _ = follow.tick(), if self.following => self.follow().await?,
                Some(change) = next_change(&mut self.monitor_watch) => {
                    if change == Change::Others {
                        self.refused = None;
                        // The picture of all monitors is made anew: one came, went or moved.
                        if self.source.lock().await.view() == View::All {
                            if let Err((error, _)) = self.show(View::All).await {
                                return Err(format!("the monitors changed and cannot be shown: {error}"));
                            }
                        }
                        self.tell_monitors().await;
                        continue;
                    }
                    let notice = SignalingMessage::MonitorChanged {
                        monitor: self.source.lock().await.monitor().unwrap_or_default(),
                        reason: change.name().to_string(),
                    };
                    if let Ok(json) = serde_json::to_string(&notice) {
                        let _ = write.send(Message::Text(json)).await;
                    }
                    return Err(format!("the shown monitor was {}; the session starts again on the main one", change.name()));
                }
                // Outgoing messages from WebRTC transport
                Some(msg) = out_rx.recv() => {
                    let json = match serde_json::to_string(&msg) {
                        Ok(j) => j,
                        Err(e) => {
                            error!(sessionId = %self.session_id, "Failed to serialize outgoing message: {}", e);
                            continue;
                        }
                    };
                    if let Err(e) = write.send(Message::Text(json)).await {
                        error!(sessionId = %self.session_id, "Failed to send WebSocket message: {}", e);
                        break;
                    }
                }

                // Incoming messages from OSPortal signaling
                incoming = read.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if let Err(e) = self.handle_incoming_text(&text).await {
                                error!(sessionId = %self.session_id, "Error handling signaling message: {}", e);
                            }
                        }
                        Some(Ok(Message::Ping(data))) => {
                            let _ = write.send(Message::Pong(data)).await;
                        }
                        Some(Ok(Message::Close(frame))) => {
                            info!(sessionId = %self.session_id, frame = ?frame, "WebSocket closed by remote");
                            break;
                        }
                        Some(Err(e)) => {
                            error!(sessionId = %self.session_id, "WebSocket read error: {}", e);
                            break;
                        }
                        None => {
                            info!(sessionId = %self.session_id, "WebSocket stream ended");
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        *self.state.write().await = SessionState::Closed;
        Ok(())
    }

    async fn handle_incoming_text(&mut self, text: &str) -> Result<(), String> {
        let v: serde_json::Value = serde_json::from_str(text)
            .map_err(|e| format!("Failed to parse signaling JSON: {} ({})", e, text))?;

        // 1. Unwrap {"type": "signal", "sessionId": "...", "signal": { ... }} if present
        let payload = if v.get("type").and_then(|t| t.as_str()) == Some("signal") {
            v.get("signal").unwrap_or(&v)
        } else {
            &v
        };

        let msg_type = payload.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match msg_type {
            "signaling-ready" => {
                info!(sessionId = %self.session_id, "Signaling ready ack received from gateway");
            }
            "offer" => {
                if let Some(sdp) = payload.get("sdp").and_then(|s| s.as_str()) {
                    info!(sessionId = %self.session_id, "Received SDP offer from browser");
                    if std::mem::take(&mut self.pause_is_over) {
                        self.transport.pause_video(false).await?;
                    }
                    self.transport.handle_sdp_offer(sdp.to_string()).await?;
                    *self.state.write().await = SessionState::Connected;
                } else {
                    error!(sessionId = %self.session_id, "Received SDP offer without 'sdp' field");
                }
            }
            "ice-candidate" => {
                let cand_val = payload.get("candidate");
                let (cand_str, mline, mid) = if let Some(cand_obj) = cand_val.and_then(|c| c.as_object()) {
                    let c_str = cand_obj.get("candidate").and_then(|c| c.as_str()).unwrap_or("").to_string();
                    let m = cand_obj.get("sdpMLineIndex").and_then(|m| m.as_u64()).map(|m| m as u32);
                    let mid = cand_obj.get("sdpMid").and_then(|m| m.as_str()).map(|m| m.to_string());
                    (c_str, m, mid)
                } else if let Some(c_str) = cand_val.and_then(|c| c.as_str()) {
                    let m = payload.get("sdpMLineIndex").and_then(|m| m.as_u64()).map(|m| m as u32);
                    let mid = payload.get("sdpMid").and_then(|m| m.as_str()).map(|m| m.to_string());
                    (c_str.to_string(), m, mid)
                } else {
                    (String::new(), None, None)
                };

                if !cand_str.is_empty() {
                    debug!(sessionId = %self.session_id, candidate = %cand_str, mline = ?mline, "Received remote ICE candidate");
                    self.transport.add_remote_ice_candidate(cand_str, mline, mid).await?;
                }
            }
            "display-target" => {
                let dt = payload.get("displayTarget").unwrap_or(payload);
                let width = dt.get("width").or_else(|| dt.get("cssWidth")).and_then(|w| w.as_u64()).unwrap_or(1280) as u32;
                let height = dt.get("height").or_else(|| dt.get("cssHeight")).and_then(|h| h.as_u64()).unwrap_or(720) as u32;
                let dpr = dt.get("dpr").or_else(|| dt.get("devicePixelRatio")).and_then(|d| d.as_f64()).unwrap_or(1.0);
                info!(sessionId = %self.session_id, width, height, dpr, "Received display-target from browser");
                if !self.transport.supports_dynamic_resize() {
                    debug!(sessionId = %self.session_id, "Ignoring live display target for fixed-geometry source");
                    return Ok(());
                }
                let target = DisplayTarget { width, height, dpr };
                let mut src = self.source.lock().await;
                let _ = src.apply_display_target(&target).await;
                let _ = self.transport.apply_display_target(&target, src.picture_size()).await;
            }
            "camera-stop" => {
                info!(sessionId = %self.session_id, "Phone stopped its camera");
                self.transport.stop_camera();
            }
            "camera-start" => {
                info!(sessionId = %self.session_id, "Phone started its camera");
                self.transport.start_camera(payload.get("deviceName").and_then(|n| n.as_str())).await;
            }
            "stream-pause" | "stream-resume" => {
                let paused = msg_type == "stream-pause" && payload.get("paused").and_then(|p| p.as_bool()).unwrap_or(true);
                info!(sessionId = %self.session_id, paused, "The viewer pauses or resumes the video");
                self.pause_is_over = false;
                self.transport.pause_video(paused).await?;
                if let Some(replies) = &self.replies {
                    let _ = replies.try_send(SignalingMessage::StreamPaused { paused });
                }
            }
            "view-monitor" => {
                self.following = false;
                self.refused = None;
                let result = match wish(payload) {
                    _ if !self.source.lock().await.monitor_choice() => Err("monitor-not-shown"),
                    None => Err("monitor-not-shown"),
                    Some(Wish::Follow) => {
                        self.following = true;
                        self.follow().await?;
                        Ok(())
                    }
                    Some(Wish::Show(view)) => match self.show(view).await {
                        Ok(()) => Ok(()),
                        Err((error, true)) => return self.end_broken(error.to_string()),
                        Err((error, false)) => Err(error.code()),
                    },
                };
                let (shown, all) = self.shown().await;
                info!(sessionId = %self.session_id, monitor = ?shown, all, following = self.following, error = ?result.err(), "The viewer chose what to see");
                self.reply(SignalingMessage::ViewMonitorResult { ok: result.is_ok(), shown, all, code: result.err().unwrap_or_default().into() });
                self.tell_monitors().await;
            }
            "keyframe-request" => {
                info!(sessionId = %self.session_id, "Browser requested a recovery keyframe");
                self.transport.request_keyframe().await?;
            }
            "browser-disconnected" => {
                info!(sessionId = %self.session_id, "Browser disconnected from session");
                self.pause_is_over = true;
                self.transport.viewer_left().await;
            }
            "disconnect" => {
                let reason = payload.get("reason").and_then(|r| r.as_str());
                info!(sessionId = %self.session_id, reason = ?reason, "Received disconnect from signaling");
            }
            "ping" => {
                // Keepalive handled
            }
            other => {
                debug!(sessionId = %self.session_id, msgType = other, "Unhandled signaling message type");
            }
        }

        Ok(())
    }
}

impl SignalingClient {
    fn reply(&self, message: SignalingMessage) {
        if let Some(replies) = &self.replies {
            let _ = replies.try_send(message);
        }
    }

    async fn shown(&self) -> (Option<String>, bool) {
        let source = self.source.lock().await;
        (source.monitor(), source.view() == View::All)
    }

    async fn tell_monitors(&self) {
        if !self.source.lock().await.monitor_choice() {
            return;
        }
        let Ok(list) = tokio::task::spawn_blocking(|| {
            let connected = monitors::connected();
            let main = monitors::main_monitor(&connected, monitors::chosen_main().as_deref()).map(|monitor| monitor.name.clone());
            monitors::describe(&connected, main.as_deref())
        }).await else { return };
        let (shown, all) = self.shown().await;
        self.reply(SignalingMessage::Monitors { list, shown, all, following: self.following });
    }

    /// Changes the view. Asking for a monitor that is shown already changes nothing.
    async fn show(&mut self, view: View) -> Result<(), (CaptureError, bool)> {
        if let View::Named(name) = &view {
            if self.source.lock().await.monitor().as_ref() == Some(name) {
                return Ok(());
            }
        }
        self.transport.show(view).await?;
        self.monitor_watch = self.source.lock().await.take_monitor_watch();
        Ok(())
    }

    /// Goes to the monitor in use, when it is another one than is shown.
    async fn follow(&mut self) -> Result<(), String> {
        let Some(display) = self.source.lock().await.captured_display() else { return Ok(()) };
        let active = match crate::source::repaint::active_monitor(&display).await {
            Ok(Some(name)) if self.refused.as_ref() != Some(&name) && self.shown().await.0.as_ref() != Some(&name) => name,
            Ok(_) => return Ok(()),
            Err(error) => {
                debug!(sessionId = %self.session_id, %error, "The desktop does not say which monitor is in use");
                return Ok(());
            }
        };
        match self.show(View::Named(active.clone())).await {
            Ok(()) => self.tell_monitors().await,
            Err((error, true)) => return self.end_broken(error.to_string()),
            Err((error, false)) => {
                warn!(sessionId = %self.session_id, monitor = %active, %error, "Could not follow to the monitor in use");
                self.refused = Some(active);
            }
        }
        Ok(())
    }

    /// The video cannot go on: the next worker starts it anew.
    fn end_broken(&self, reason: String) -> Result<(), String> {
        error!(sessionId = %self.session_id, %reason, "The picture could not change to another monitor; exiting for a fresh worker");
        end_session(&self.transport.fatal_signal(), EXIT_MEDIA_FAILED);
        Err(reason)
    }
}

/// The request that opens the relay's socket. The token goes in a header: an address is written to the logs of
/// every server on the way.
fn relay_request(url: &str, token: &str) -> Result<Request, String> {
    let mut request = url.into_client_request().map_err(|e| format!("The relay's address is not valid: {e}"))?;
    if request.uri().query().is_some() {
        return Err("The relay's address carries a query; the token belongs in the header".into());
    }
    if !token.is_empty() {
        let mut value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "The relay's token is not valid".to_string())?;
        value.set_sensitive(true);
        request.headers_mut().insert(AUTHORIZATION, value);
    }
    Ok(request)
}

/// Chooses the crypto for `wss://` once per process; a second call changes nothing.
fn use_tls_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

#[cfg(test)]
mod view_tests {
    use super::*;

    #[test]
    fn understands_what_the_viewer_wants_to_see() {
        let ask = |json: serde_json::Value| wish(&json);
        assert_eq!(ask(serde_json::json!({ "name": "DP-1" })), Some(Wish::Show(View::Named("DP-1".into()))));
        assert_eq!(ask(serde_json::json!({ "all": true })), Some(Wish::Show(View::All)));
        assert_eq!(ask(serde_json::json!({ "follow": true, "name": "DP-1" })), Some(Wish::Follow));
        assert_eq!(ask(serde_json::json!({ "all": false, "name": "" })), None);
        assert_eq!(ask(serde_json::json!({ "name": 1 })), None);
    }
}

#[cfg(test)]
mod secure_connection_tests {
    use super::*;

    #[test]
    fn the_token_travels_in_a_header_and_never_in_the_address() {
        let request = relay_request("wss://relay.example/agent/remote-worker/x", "abc.def").unwrap();
        assert_eq!(request.uri().to_string(), "wss://relay.example/agent/remote-worker/x");
        assert_eq!(request.headers()[AUTHORIZATION], "Bearer abc.def");
        assert!(!format!("{:?}", request.headers()).contains("abc.def"), "not even in a debug line");
        assert!(relay_request("wss://relay.example/x?token=abc", "abc").is_err());
        assert!(!relay_request("ws://localhost:4036/x", "").unwrap().headers().contains_key(AUTHORIZATION));
    }

    /// A build without TLS refuses every `wss://` address before it opens a connection, and
    /// every portal outside a developer's own computer is `wss://`.
    #[tokio::test]
    async fn a_secure_address_reaches_the_tls_handshake() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let first_byte = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.read_u8().await.unwrap()
        });
        use_tls_provider();
        let _ = connect_async(format!("wss://localhost:{port}/agent/remote-worker/x")).await;
        let byte = tokio::time::timeout(std::time::Duration::from_secs(5), first_byte)
            .await.expect("no connection was opened").unwrap();
        assert_eq!(byte, 0x16, "the first byte must be a TLS handshake record");
    }
}
