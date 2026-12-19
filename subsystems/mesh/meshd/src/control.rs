//! The control socket `/run/appmage/mesh/control.sock` (spec §5.2, §7.2, §11.2 T10).
//! Who may send what is decided by the peer's SO_PEERCRED uid alone:
//!   - signed frames (maps, revocations, tokens) only from the machine-agent uid;
//!   - mutations (enable/disable, leave, rotate-key) only from uid 0 (Root1);
//!   - status reads go to the separate read-only status socket, never here.

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    AgentFrame,
    Mutation,
}

pub fn authorize(peer_uid: u32, agent_uid: u32, kind: RequestKind) -> bool {
    match kind {
        RequestKind::AgentFrame => peer_uid == agent_uid && agent_uid != 0,
        RequestKind::Mutation => peer_uid == 0,
    }
}

pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Portal → machine frames meshd accepts from the agent (spec §5.2).
#[derive(Debug, Clone, PartialEq)]
pub enum InboundFrame {
    Map { envelope: Value, base_seq: Option<u64> },
    Revoke { envelope: Value },
    EdgeToken { scope: String, token: String },
    CallMeMaybe { peer: String, endpoints: Vec<String> },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MapFrame {
    #[allow(dead_code)]
    r#type: String,
    envelope: Value,
    #[serde(default)]
    base_seq: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevokeFrame {
    #[allow(dead_code)]
    r#type: String,
    envelope: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenFrame {
    #[allow(dead_code)]
    r#type: String,
    scope: String,
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CallFrame {
    #[allow(dead_code)]
    r#type: String,
    peer: String,
    endpoints: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameError(pub String);

/// One request on the control socket: a portal frame the agent forwards, the
/// agent's own asks, or a Root1 mutation.
#[derive(Debug, Clone, PartialEq)]
pub enum ControlRequest {
    Frame(InboundFrame),
    /// The portal's answer to `mesh-register` (pins the enrolment once).
    RegisterResult(Value),
    /// The agent's channel came up: meshd answers with `mesh-register` and `mesh-status`.
    AgentHello,
    /// The agent collects frames meshd wants sent (`mesh-rotate`, `mesh-status`).
    AgentPoll,
    /// Root1 `MeshSetEnabled` (spec §7.2).
    SetEnabled(bool),
    /// Root1: the machine left the account; wipe keys, map and interface (§5.3 step 6).
    Leave,
    /// Root1: rotate the node key now (§11.4, on demand).
    RotateNow,
}

impl ControlRequest {
    pub fn kind(&self) -> RequestKind {
        match self {
            ControlRequest::Frame(_) | ControlRequest::RegisterResult(_) | ControlRequest::AgentHello | ControlRequest::AgentPoll => RequestKind::AgentFrame,
            ControlRequest::SetEnabled(_) | ControlRequest::Leave | ControlRequest::RotateNow => RequestKind::Mutation,
        }
    }
}

/// Decode a control request; portal frames go through the strict `decode_frame`.
pub fn decode_request(input: &[u8]) -> Result<ControlRequest, FrameError> {
    if input.len() > MAX_FRAME_BYTES {
        return Err(FrameError("frame too large".into()));
    }
    let value: Value = serde_json::from_slice(input).map_err(|_| FrameError("not JSON".into()))?;
    let ty = value.get("type").and_then(Value::as_str).unwrap_or_default();
    let only_type = value.as_object().is_some_and(|o| o.len() == 1);
    match ty {
        "agent-hello" if only_type => Ok(ControlRequest::AgentHello),
        "agent-poll" if only_type => Ok(ControlRequest::AgentPoll),
        "mesh-leave" if only_type => Ok(ControlRequest::Leave),
        "mesh-rotate-now" if only_type => Ok(ControlRequest::RotateNow),
        "mesh-set-enabled" => match (value.get("enabled").and_then(Value::as_bool), value.as_object().map(|o| o.len())) {
            (Some(on), Some(2)) => Ok(ControlRequest::SetEnabled(on)),
            _ => Err(FrameError("mesh-set-enabled: {enabled: bool} only".into())),
        },
        "mesh-register-result" => {
            let allowed = ["type", "ok", "code", "nodeId", "tenantId", "addresses", "signerKeys"];
            if value.as_object().is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str()))) {
                Ok(ControlRequest::RegisterResult(value))
            } else {
                Err(FrameError("mesh-register-result: unknown field".into()))
            }
        }
        "agent-hello" | "agent-poll" | "mesh-leave" | "mesh-rotate-now" => Err(FrameError(format!("{ty}: no fields allowed"))),
        _ => decode_frame(input).map(ControlRequest::Frame),
    }
}

/// Strict decode of one frame. Contents (maps, tokens) are verified by their consumers.
pub fn decode_frame(input: &[u8]) -> Result<InboundFrame, FrameError> {
    if input.len() > MAX_FRAME_BYTES {
        return Err(FrameError("frame too large".into()));
    }
    let value: Value = serde_json::from_slice(input).map_err(|_| FrameError("not JSON".into()))?;
    let ty = value.get("type").and_then(Value::as_str).ok_or_else(|| FrameError("no type".into()))?.to_owned();
    let err = |e: serde_json::Error| FrameError(format!("{ty}: {e}"));
    match ty.as_str() {
        "mesh-map" => {
            let f: MapFrame = serde_json::from_value(value).map_err(err)?;
            if !f.envelope.is_object() {
                return Err(FrameError("mesh-map: envelope must be an object".into()));
            }
            Ok(InboundFrame::Map { envelope: f.envelope, base_seq: f.base_seq })
        }
        "mesh-revoke" => {
            let f: RevokeFrame = serde_json::from_value(value).map_err(err)?;
            Ok(InboundFrame::Revoke { envelope: f.envelope })
        }
        "mesh-edge-token" => {
            let f: TokenFrame = serde_json::from_value(value).map_err(err)?;
            if !matches!(f.scope.as_str(), "relay" | "link-connector" | "turn") || f.token.len() > 4096 {
                return Err(FrameError("mesh-edge-token: bad scope or token".into()));
            }
            Ok(InboundFrame::EdgeToken { scope: f.scope, token: f.token })
        }
        "mesh-call-me-maybe" => {
            let f: CallFrame = serde_json::from_value(value).map_err(err)?;
            if f.peer.is_empty() || f.peer.len() > 128 || f.endpoints.len() > 16 || f.endpoints.iter().any(|e| e.len() > 64) {
                return Err(FrameError("mesh-call-me-maybe: bad fields".into()));
            }
            Ok(InboundFrame::CallMeMaybe { peer: f.peer, endpoints: f.endpoints })
        }
        _ => Err(FrameError("unknown frame type".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_agent_sends_frames_and_only_root_mutates() {
        let agent = 961;
        assert!(authorize(agent, agent, RequestKind::AgentFrame));
        assert!(!authorize(1000, agent, RequestKind::AgentFrame), "a desktop user can't inject frames");
        assert!(!authorize(0, agent, RequestKind::AgentFrame), "root is not the agent");
        assert!(authorize(0, agent, RequestKind::Mutation));
        assert!(!authorize(agent, agent, RequestKind::Mutation), "the agent can't enable or disable the mesh");
        assert!(!authorize(1000, agent, RequestKind::Mutation));
        assert!(!authorize(0, 0, RequestKind::AgentFrame), "misconfigured agent uid 0 never authorizes frames");
    }

    #[test]
    fn frames_decode_strictly() {
        assert!(matches!(decode_frame(br#"{"type":"mesh-map","envelope":{"v":1},"baseSeq":3}"#), Ok(InboundFrame::Map { base_seq: Some(3), .. })));
        assert!(decode_frame(br#"{"type":"mesh-map","envelope":{"v":1},"extra":1}"#).is_err());
        assert!(decode_frame(br#"{"type":"mesh-register","nodeKey":"x"}"#).is_err(), "agent→portal frames are not accepted here");
        assert!(decode_frame(br#"{"type":"mesh-edge-token","scope":"root","token":"t"}"#).is_err());
        assert!(decode_frame(b"\xff\xfe").is_err());
    }
}
