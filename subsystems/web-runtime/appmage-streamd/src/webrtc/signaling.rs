use std::sync::Arc;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, Mutex, RwLock};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, error, info};

use crate::control::protocol::DisplayTarget;
use crate::session::capabilities::SourceCapabilities;
use crate::session::state::SessionState;
use crate::source::traits::StreamSource;
use crate::webrtc::transport::WebRtcTransport;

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
    /// The phone camera's state on this machine: asking, live, denied, stopped.
    #[serde(rename = "camera-state")]
    CameraState {
        state: String,
        #[serde(default)]
        reason: String,
    },
    #[serde(rename = "ping")]
    Ping,
    #[serde(rename = "pong")]
    Pong,
}

fn default_dpr() -> f64 {
    1.0
}

pub struct SignalingClient {
    url: String,
    token: String,
    session_id: String,
    capabilities: SourceCapabilities,
    transport: WebRtcTransport,
    state: Arc<RwLock<SessionState>>,
    source: Arc<Mutex<Box<dyn StreamSource>>>,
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
        }
    }

    pub async fn run(&mut self) -> Result<(), String> {
        // Construct full URL with token query param or authorization header
        let url = if self.url.contains("token=") || self.token.is_empty() {
            self.url.clone()
        } else if self.url.contains('?') {
            format!("{}&token={}", self.url, self.token)
        } else {
            format!("{}?token={}", self.url, self.token)
        };

        info!(sessionId = %self.session_id, "Connecting to WebSocket signaling: {}", self.url);

        let (ws_stream, _) = connect_async(&url)
            .await
            .map_err(|e| format!("WebSocket connection failed: {}", e))?;

        let (mut write, mut read) = ws_stream.split();

        let source_type = self.source.lock().await.source_type().to_string();
        let relative_pointer = source_type != "spice";
        let camera_in = crate::camera::ingress_supported(&source_type);
        // 1. Send worker-ready matching OSPortal expected structure
        let ready_msg = serde_json::json!({
            "type": "worker-ready",
            "sessionId": self.session_id,
            "capabilities": {
                "signaling": true,
                "media": "gstreamer-pipewire-webrtc",
                "video": "vp8",
                "audio": "opus",
                "cursor": false,
                "audioIn": self.capabilities.audio_in,
                "keyboard": true,
                "pointer": true,
                "clipboard": true,
                "login": self.capabilities.login,
                // appmage-remote-inputd takes relative motion (MageLink touchpad);
                // a phone camera becomes a PipeWire camera after the person here allows it.
                "relativePointer": relative_pointer,
                "cameraIn": camera_in
            }
        });
        write
            .send(Message::Text(ready_msg.to_string()))
            .await
            .map_err(|e| format!("Failed to send worker-ready: {}", e))?;

        info!(sessionId = %self.session_id, "Sent worker-ready with capabilities: {:?}", self.capabilities);

        // Channel for outgoing signaling messages from WebRtcTransport (answer, ice candidates)
        let (out_tx, mut out_rx) = mpsc::channel::<SignalingMessage>(64);
        self.transport.set_signaling_sender(out_tx).await;

        // Initialize WebRTC pipeline
        self.transport.initialize_pipeline().await?;

        // Signaling message pump
        let fatal = self.transport.fatal_signal();
        loop {
            tokio::select! {
                // A fatal media error in the shared daemon ends this session only.
                _ = fatal.notified() => {
                    return Err("media failed; session ended".to_string());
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
                let _ = self.transport.apply_display_target(&target).await;
            }
            "camera-stop" => {
                info!(sessionId = %self.session_id, "Phone stopped its camera");
                self.transport.stop_camera().await;
            }
            "camera-start" => {
                info!(sessionId = %self.session_id, "Phone started its camera");
                self.transport.start_camera();
            }
            "keyframe-request" => {
                info!(sessionId = %self.session_id, "Browser requested a recovery keyframe");
                self.transport.request_keyframe().await?;
            }
            "browser-disconnected" => {
                info!(sessionId = %self.session_id, "Browser disconnected from session");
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
