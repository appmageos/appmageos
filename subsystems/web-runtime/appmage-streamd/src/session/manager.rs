use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::info;

use crate::control::protocol::{CreateSessionParams, DisplayTarget, SessionDetails, SessionSummary};
use crate::runtime::GlibBridge;
use crate::session::session::RemoteStreamSession;
use crate::source::input_only::InputOnlySource;
use crate::source::private::PrivateSessionSource;
use crate::source::shadow::ShadowSessionSource;
use crate::source::spice::SpiceVmSource;
use crate::source::traits::StreamSource;

#[derive(Clone)]
pub struct SessionManager {
    sessions: Arc<RwLock<HashMap<String, Arc<RemoteStreamSession>>>>,
    bridge: GlibBridge,
}

impl SessionManager {
    pub fn new(bridge: GlibBridge) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            bridge,
        }
    }

    pub async fn create_session(&self, params: CreateSessionParams) -> Result<SessionSummary, String> {
        let mut map = self.sessions.write().await;
        if map.contains_key(&params.session_id) {
            return Err(format!("Session already exists: {}", params.session_id));
        }

        let source: Box<dyn StreamSource> = match params.source_type.as_str() {
            "shadow" => {
                let display = params
                    .source_config
                    .get("waylandDisplay")
                    .and_then(|v| v.as_str())
                    .unwrap_or("wayland-1")
                    .to_string();
                let node = params
                    .source_config
                    .get("pipewireNode")
                    .and_then(|v| v.as_u64())
                    .map(|v| v as u32);
                Box::new(ShadowSessionSource::new(params.session_id.clone(), display, node))
            }
            "input" => {
                let display = params.source_config.get("waylandDisplay").and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing waylandDisplay in sourceConfig".to_string())?;
                Box::new(InputOnlySource::new(params.session_id.clone(), display.to_string()))
            }
            "private" => Box::new(PrivateSessionSource::new(params.session_id.clone())),
            "spice" => {
                let socket = params
                    .source_config
                    .get("spiceSocket")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Missing spiceSocket in sourceConfig".to_string())?
                    .to_string();
                Box::new(SpiceVmSource::new(params.session_id.clone(), socket))
            }
            other => return Err(format!("Unsupported source type: {}", other)),
        };

        let session = Arc::new(RemoteStreamSession::new(
            params.session_id.clone(),
            source,
            params.signaling_url,
            params.signaling_token,
            params.ice_servers,
            params.requested_capabilities,
            params.display_target,
        ));

        // Start session async
        session.start(self.bridge.clone()).await?;

        let summary = session.summary().await;
        map.insert(params.session_id, session);

        Ok(summary)
    }

    pub async fn close_session(&self, session_id: &str, reason: Option<String>) -> Result<(), String> {
        let session = {
            let mut map = self.sessions.write().await;
            map.remove(session_id)
        };

        match session {
            Some(s) => {
                info!(sessionId = %session_id, reason = ?reason, "Closing stream session");
                s.stop().await;
                Ok(())
            }
            None => Err(format!("Session not found: {}", session_id)),
        }
    }

    pub async fn wait_session(&self, session_id: &str) {
        let session = {
            let map = self.sessions.read().await;
            map.get(session_id).cloned()
        };
        if let Some(s) = session {
            s.wait_closed().await;
        }
    }

    pub async fn update_session(&self, session_id: &str, display_target: Option<DisplayTarget>) -> Result<(), String> {
        let map = self.sessions.read().await;
        match map.get(session_id) {
            Some(s) => {
                if let Some(target) = display_target {
                    s.apply_display_target(&target).await;
                }
                Ok(())
            }
            None => Err(format!("Session not found: {}", session_id)),
        }
    }

    pub async fn get_session(&self, session_id: &str) -> Result<SessionDetails, String> {
        let map = self.sessions.read().await;
        match map.get(session_id) {
            Some(s) => Ok(s.details().await),
            None => Err(format!("Session not found: {}", session_id)),
        }
    }

    pub async fn list_sessions(&self) -> Vec<SessionSummary> {
        let map = self.sessions.read().await;
        let mut list = Vec::with_capacity(map.len());
        for session in map.values() {
            list.push(session.summary().await);
        }
        list
    }

    pub async fn close_all(&self) {
        let sessions = {
            let mut map = self.sessions.write().await;
            map.drain().map(|(_, s)| s).collect::<Vec<_>>()
        };

        for session in sessions {
            session.stop().await;
        }
    }
}
