use std::sync::Arc;
use std::collections::HashMap;
use tokio::sync::{mpsc, watch, Mutex};
use tracing::{info, trace, warn};

use crate::input::protocol::InputAck;
use crate::source::traits::{AuthResult, StreamSource};

pub struct DataChannelDispatcher {
    session_id: String,
    source: Arc<Mutex<Box<dyn StreamSource>>>,
    pointer_sequence: Mutex<u64>,
    pressed: Mutex<HashMap<String, serde_json::Value>>,
}

impl DataChannelDispatcher {
    pub fn new(session_id: String, source: Arc<Mutex<Box<dyn StreamSource>>>) -> Self {
        Self {
            session_id,
            source,
            pointer_sequence: Mutex::new(0),
            pressed: Mutex::new(HashMap::new()),
        }
    }

    /// Handles an incoming message on the `appmage-pointer` DataChannel
    pub async fn handle_pointer_message(&self, text: &str) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else { return; };
        // Unreliable motion is replaceable, and may arrive after a newer click.
        // Never allow this channel to inject reliable key/button events.
        if value.get("type").and_then(|v| v.as_str()) != Some("pointer-motion-absolute") { return; }
        let mut latest = self.pointer_sequence.lock().await;
        if let Some(sequence) = value.get("inputSequence").and_then(|v| v.as_u64()) {
            if sequence <= *latest { return; }
            *latest = sequence;
        }
        let mut src = self.source.lock().await;
        if let Err(e) = src.handle_raw_input(text).await {
            trace!(sessionId = %self.session_id, "Pointer input error: {}", e);
        }
    }

    /// The session clipboard this viewer's `appmage-clipboard` channel works on.
    pub async fn clipboard_env(&self) -> Option<crate::clipboard::ClipboardEnv> {
        self.source.lock().await.clipboard_env()
    }

    /// Handles a browser message on `appmage-clipboard`: the text goes onto the session
    /// clipboard. Returns the text set, so the monitor does not send it straight back.
    pub async fn handle_clipboard_message(&self, text: &str) -> Option<String> {
        let Some(body) = crate::clipboard::parse_incoming(text) else {
            warn!(sessionId = %self.session_id, bytes = text.len(), "Clipboard message refused (not clipboard text or over 1 MiB)");
            return None;
        };
        let Some(env) = self.clipboard_env().await else {
            warn!(sessionId = %self.session_id, "No session clipboard for this source");
            return None;
        };
        match crate::clipboard::write(&env, &body).await {
            Ok(()) => {
                info!(sessionId = %self.session_id, bytes = body.len(), "Browser clipboard set on the session");
                Some(body)
            }
            Err(error) => {
                warn!(sessionId = %self.session_id, %error, "Could not set the session clipboard");
                None
            }
        }
    }

    /// Handles an incoming message on the `appmage-input` DataChannel, returning an optional ACK
    pub async fn handle_input_message(&self, text: &str) -> Option<String> {
        let (seq, sent_at) = if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
            let s = val.get("inputSequence").and_then(|v| v.as_u64());
            let t = val.get("clientSentAt").and_then(|v| v.as_f64());
            if val.get("type").and_then(|v| v.as_str()) == Some("pointer-button") {
                if let Some(sequence) = s {
                    let mut latest = self.pointer_sequence.lock().await;
                    *latest = (*latest).max(sequence);
                }
            }
            (s, t)
        } else {
            (None, None)
        };

        // Forward to source
        {
            let mut pressed = self.pressed.lock().await;
            let mut released_key = None;
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) {
                let kind = value.get("type").and_then(|v| v.as_str());
                let key = match kind {
                    Some("key") => value.get("code").and_then(|v| v.as_str()).map(|code| format!("key:{code}")),
                    Some("pointer-button") => value.get("button").and_then(|v| v.as_u64()).map(|button| format!("button:{button}")),
                    _ => None,
                };
                if let Some(key) = key {
                    if value.get("state").and_then(|v| v.as_str()) == Some("down") {
                        value["state"] = serde_json::json!("up");
                        value["buttons"] = serde_json::json!(0);
                        pressed.insert(key, value);
                    } else {
                        released_key = Some(key);
                    }
                }
            }
            // Register a compensating release before any await that can be
            // cancelled after a source partially applied a press.
            let mut src = self.source.lock().await;
            if let Err(e) = src.handle_raw_input(text).await {
                warn!(sessionId = %self.session_id, "Source input handler error: {}", e);
                return None;
            }
            if let Some(key) = released_key { pressed.remove(&key); }
        }

        // Return ACK if requested
        if let (Some(s), Some(t)) = (seq, sent_at) {
            let ack = InputAck::new(s, t);
            serde_json::to_string(&ack).ok()
        } else {
            None
        }
    }

    /// Release only events this viewer applied; do not carry held input into a
    /// new viewer connection. Called after its input worker is stopped.
    pub async fn release_inputs(&self) {
        let mut pressed = self.pressed.lock().await;
        let mut src = self.source.lock().await;
        for (_, value) in pressed.drain() {
            if let Err(error) = src.handle_raw_input(&value.to_string()).await {
                warn!(sessionId = %self.session_id, %error, "Failed to release disconnected viewer input");
            }
        }
    }

    /// Handles an incoming message on the `appmage-auth` DataChannel
    pub async fn handle_auth_message(&self, text: &str) -> Option<String> {
        info!(sessionId = %self.session_id, "Received auth DataChannel message");
        let mut src = self.source.lock().await;
        match src.handle_auth(text).await {
            Ok(AuthResult::Success { username }) => {
                Some(serde_json::json!({
                    "type": "auth-result",
                    "ok": true,
                    "success": true,
                    "username": username
                }).to_string())
            }
            Ok(AuthResult::Failure { reason }) => {
                Some(serde_json::json!({
                    "type": "auth-result",
                    "ok": false,
                    "success": false,
                    "error": reason.clone(),
                    "reason": reason
                }).to_string())
            }
            Ok(AuthResult::Response(resp)) => {
                if let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&resp) {
                    if val.get("type").is_none() {
                        val["type"] = serde_json::json!("auth-result");
                    }
                    Some(val.to_string())
                } else {
                    Some(resp)
                }
            }
            Ok(AuthResult::Handled) => None,
            Ok(AuthResult::NotApplicable) => None,
            Err(e) => {
                Some(serde_json::json!({
                    "type": "auth-result",
                    "ok": false,
                    "success": false,
                    "error": e.to_string(),
                    "reason": e.to_string()
                }).to_string())
            }
        }
    }
}

/// One consumer preserves reliable delivery order after the WebRTC callback.
/// Motion has a single replaceable slot, so a blocked source cannot accumulate
/// seconds of obsolete pointer work. Keys/buttons never share that lossy slot.
pub fn input_mailbox() -> (mpsc::Sender<String>, watch::Sender<Option<String>>, InputReceiver) {
    let (reliable_tx, reliable) = mpsc::channel(256);
    let (motion_tx, motion) = watch::channel(None);
    (reliable_tx, motion_tx, InputReceiver { reliable, motion })
}

pub fn queue_motion(sender: &watch::Sender<Option<String>>, text: String) {
    if text.len() > 8192 { return; }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return; };
    if value.get("type").and_then(|v| v.as_str()) != Some("pointer-motion-absolute") { return; }
    let sequence = value.get("inputSequence").and_then(|v| v.as_u64());
    sender.send_if_modified(|slot| {
        let previous = slot.as_ref().and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .and_then(|value| value.get("inputSequence").and_then(|v| v.as_u64()));
        if let (Some(new), Some(old)) = (sequence, previous) {
            if new <= old { return false; }
        }
        *slot = Some(text);
        true
    });
}

pub struct InputReceiver {
    reliable: mpsc::Receiver<String>,
    motion: watch::Receiver<Option<String>>,
}

impl InputReceiver {
    pub async fn next(&mut self) -> Option<(bool, String)> {
        loop {
            tokio::select! {
                biased;
                value = self.reliable.recv() => return value.map(|text| (false, text)),
                result = self.motion.changed() => {
                    if result.is_err() { return None; }
                    let value = self.motion.borrow_and_update().clone();
                    if let Some(text) = value { return Some((true, text)); }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn motion_flood_keeps_only_latest_without_losing_releases() {
        let (keys, motion, mut receiver) = input_mailbox();
        keys.try_send("down".into()).unwrap();
        for sequence in 0..10_000 { motion.send_replace(Some(sequence.to_string())); }
        keys.try_send("up".into()).unwrap();
        assert_eq!(receiver.next().await, Some((false, "down".into())));
        assert_eq!(receiver.next().await, Some((false, "up".into())));
        assert_eq!(receiver.next().await, Some((true, "9999".into())));
    }

    #[tokio::test]
    async fn reliable_overload_is_explicit_and_bounded() {
        let (keys, _motion, _receiver) = input_mailbox();
        for _ in 0..256 { keys.try_send("key".into()).unwrap(); }
        assert!(matches!(keys.try_send("release".into()), Err(mpsc::error::TrySendError::Full(_))));
    }

    #[tokio::test]
    async fn reordered_motion_cannot_replace_newer_pending_position() {
        let (_keys, motion, mut receiver) = input_mailbox();
        let newest = r#"{"type":"pointer-motion-absolute","inputSequence":12}"#;
        queue_motion(&motion, newest.into());
        queue_motion(&motion, r#"{"type":"pointer-motion-absolute","inputSequence":11}"#.into());
        queue_motion(&motion, r#"{"type":"key","state":"down","inputSequence":13}"#.into());
        assert_eq!(receiver.next().await, Some((true, newest.into())));
    }
}
