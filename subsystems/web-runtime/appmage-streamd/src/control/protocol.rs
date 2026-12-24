use serde::{Deserialize, Serialize};
use crate::session::capabilities::SourceCapabilities;
use crate::session::state::SessionState;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerConfig {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayTarget {
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_dpr")]
    pub dpr: f64,
}

fn default_dpr() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum ControlRequest {
    #[serde(rename = "StreamControl:CreateSession")]
    CreateSession(CreateSessionParams),

    #[serde(rename = "StreamControl:CloseSession")]
    CloseSession(CloseSessionParams),

    #[serde(rename = "StreamControl:UpdateSession")]
    UpdateSession(UpdateSessionParams),

    #[serde(rename = "StreamControl:GetSession")]
    GetSession(GetSessionParams),

    #[serde(rename = "StreamControl:ListSessions")]
    ListSessions(ListSessionsParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionParams {
    pub session_id: String,
    pub signaling_url: String,
    pub signaling_token: String,
    pub source_type: String, // "shadow" | "input" | "private" | "spice"
    #[serde(default)]
    pub source_config: serde_json::Value,
    #[serde(default)]
    pub ice_servers: Vec<IceServerConfig>,
    #[serde(default)]
    pub requested_capabilities: Option<SourceCapabilities>,
    #[serde(default)]
    pub display_target: Option<DisplayTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseSessionParams {
    pub session_id: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionParams {
    pub session_id: String,
    #[serde(default)]
    pub display_target: Option<DisplayTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionParams {
    pub session_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ListSessionsParams {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub source_type: String,
    pub state: SessionState,
    pub capabilities: SourceCapabilities,
    pub uptime_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetails {
    pub session_id: String,
    pub source_type: String,
    pub state: SessionState,
    pub capabilities: SourceCapabilities,
    pub uptime_seconds: u64,
    pub frames_encoded: u64,
    pub frames_dropped: u64,
    pub audio_packets: u64,
    pub client_rtt_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl<T> ControlResponse<T> {
    pub fn ok(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(message: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(message.into()),
        }
    }
}
