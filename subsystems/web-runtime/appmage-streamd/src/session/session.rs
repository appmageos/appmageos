use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Mutex, RwLock};
use tracing::{error, info};

use crate::control::protocol::{DisplayTarget, IceServerConfig, SessionDetails, SessionSummary};
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::session::state::SessionState;
use crate::source::traits::StreamSource;
use crate::webrtc::signaling::SignalingClient;
use crate::webrtc::transport::WebRtcTransport;

pub struct RemoteStreamSession {
    pub session_id: String,
    pub source_type: String,
    pub source: Arc<Mutex<Box<dyn StreamSource>>>,
    pub state: Arc<RwLock<SessionState>>,
    pub capabilities: SourceCapabilities,
    pub created_at: Instant,
    pub signaling_url: String,
    pub signaling_token: String,
    pub ice_servers: Vec<IceServerConfig>,
    pub initial_display_target: Option<DisplayTarget>,
    pub transport: Arc<Mutex<Option<WebRtcTransport>>>,
    pub notify_closed: Arc<tokio::sync::Notify>,
}

impl RemoteStreamSession {
    pub fn new(
        session_id: String,
        source: Box<dyn StreamSource>,
        signaling_url: String,
        signaling_token: String,
        ice_servers: Vec<IceServerConfig>,
        requested_capabilities: Option<SourceCapabilities>,
        initial_display_target: Option<DisplayTarget>,
    ) -> Self {
        let source_type = source.source_type().to_string();
        let capabilities = match requested_capabilities {
            Some(req) => source.capabilities().intersect(&req),
            None => source.capabilities(),
        };

        Self {
            session_id,
            source_type,
            source: Arc::new(Mutex::new(source)),
            state: Arc::new(RwLock::new(SessionState::Creating)),
            capabilities,
            created_at: Instant::now(),
            signaling_url,
            signaling_token,
            ice_servers,
            initial_display_target,
            transport: Arc::new(Mutex::new(None)),
            notify_closed: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub async fn start(&self, bridge: GlibBridge) -> Result<(), String> {
        info!(sessionId = %self.session_id, "Starting RemoteStreamSession");
        *self.state.write().await = SessionState::ConnectingSource;

        // 1. Start stream source
        {
            let mut src = self.source.lock().await;
            src.start(&bridge)
                .await
                .map_err(|e| format!("Failed to start stream source: {}", e))?;
        }

        // 2. Initialize signaling and transport asynchronously
        let session_id = self.session_id.clone();
        let signaling_url = self.signaling_url.clone();
        let signaling_token = self.signaling_token.clone();
        let ice_servers = self.ice_servers.clone();
        let capabilities = self.capabilities.clone();
        let state = self.state.clone();
        let source = self.source.clone();
        let transport_slot = self.transport.clone();
        let notify_closed = self.notify_closed.clone();
        let initial_display_target = self.initial_display_target.clone();

        tokio::spawn(async move {
            info!(sessionId = %session_id, "Connecting to OSPortal signaling");
            *state.write().await = SessionState::Negotiating;

            let transport = WebRtcTransport::new(
                session_id.clone(),
                source.clone(),
                capabilities.clone(),
                ice_servers,
                bridge.clone(),
                initial_display_target,
            );

            *transport_slot.lock().await = Some(transport.clone());

            let mut client = SignalingClient::new(
                signaling_url,
                signaling_token,
                session_id.clone(),
                capabilities,
                transport,
                state.clone(),
                source.clone(),
            );

            let run_res = client.run().await;
            if let Err(e) = run_res {
                error!(sessionId = %session_id, "Signaling loop error: {}", e);
                *state.write().await = SessionState::Failed;
            } else {
                info!(sessionId = %session_id, "Signaling loop ended cleanly");
                *state.write().await = SessionState::Closed;
            }

            // Immediately tear down transport pipeline and stop stream source to release GPU/CPU encoders
            let closing = crate::runtime::closing(&session_id);
            if let Some(transport) = transport_slot.lock().await.take() {
                transport.teardown().await;
            }
            let mut src = source.lock().await;
            let _ = src.stop().await;
            if let Some(deadline) = closing {
                deadline.done();
            }

            notify_closed.notify_waiters();
        });

        Ok(())
    }

    pub async fn stop(&self) {
        info!(sessionId = %self.session_id, "Stopping RemoteStreamSession");
        *self.state.write().await = SessionState::Closing;

        if let Some(transport) = self.transport.lock().await.take() {
            transport.teardown().await;
        }

        let mut src = self.source.lock().await;
        let _ = src.stop().await;

        *self.state.write().await = SessionState::Closed;
        self.notify_closed.notify_waiters();
    }

    pub async fn wait_closed(&self) {
        let current_state = self.state.read().await.clone();
        if current_state == SessionState::Closed || current_state == SessionState::Failed {
            return;
        }
        self.notify_closed.notified().await;
    }

    pub async fn apply_display_target(&self, target: &DisplayTarget) {
        let mut src = self.source.lock().await;
        let _ = src.apply_display_target(target).await;
        if let Some(transport) = self.transport.lock().await.as_ref() {
            let _ = transport.apply_display_target(target, src.picture_size()).await;
        }
    }

    pub async fn summary(&self) -> SessionSummary {
        SessionSummary {
            session_id: self.session_id.clone(),
            source_type: self.source_type.clone(),
            state: self.state.read().await.clone(),
            capabilities: self.capabilities.clone(),
            uptime_seconds: self.created_at.elapsed().as_secs(),
        }
    }

    pub async fn details(&self) -> SessionDetails {
        SessionDetails {
            session_id: self.session_id.clone(),
            source_type: self.source_type.clone(),
            state: self.state.read().await.clone(),
            capabilities: self.capabilities.clone(),
            uptime_seconds: self.created_at.elapsed().as_secs(),
            frames_encoded: 0,
            frames_dropped: 0,
            audio_packets: 0,
            client_rtt_ms: None,
        }
    }
}
