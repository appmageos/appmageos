use std::sync::Arc;
use std::collections::HashMap;
use tokio::sync::{mpsc, watch, Mutex};
use tracing::{info, trace, warn};

use crate::input::protocol::InputAck;
use crate::input::touchpad::{FingerInput, RelativeTotals};
use crate::source::traits::{AuthResult, StreamSource};

pub struct DataChannelDispatcher {
    session_id: String,
    source: Arc<Mutex<Box<dyn StreamSource>>>,
    pointer_sequence: Mutex<u64>,
    relative_totals: std::sync::Mutex<RelativeTotals>,
    fingers: std::sync::Mutex<FingerInput>,
    pressed: Mutex<HashMap<String, serde_json::Value>>,
}

impl DataChannelDispatcher {
    pub fn new(session_id: String, source: Arc<Mutex<Box<dyn StreamSource>>>) -> Self {
        Self {
            session_id,
            source,
            pointer_sequence: Mutex::new(0),
            relative_totals: Default::default(),
            fingers: Default::default(),
            pressed: Mutex::new(HashMap::new()),
        }
    }

    /// A new `appmage-pointer` channel counts its totals from zero.
    pub fn pointer_channel_opened(&self) {
        *self.relative_totals.lock().unwrap_or_else(|e| e.into_inner()) = RelativeTotals::default();
    }

    /// Handles an incoming message on the `appmage-pointer` DataChannel
    pub async fn handle_pointer_message(&self, text: &str) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else { return; };
        // Unreliable motion is replaceable, and may arrive after a newer click.
        // Never allow this channel to inject reliable key/button events.
        let kind = value.get("type").and_then(|v| v.as_str());
        if kind == Some("pointer-motion-relative") {
            // Its own sequence: a click that overtook this motion must not discard it.
            let motion = self.relative_totals.lock().unwrap_or_else(|e| e.into_inner()).apply(&value);
            let Some(motion) = motion else { return; };
            if let Err(e) = self.source.lock().await.handle_raw_input(&motion.to_string()).await {
                trace!(sessionId = %self.session_id, "Pointer input error: {}", e);
            }
            return;
        }
        if kind != Some("pointer-motion-absolute") { return; }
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
            // Motion on this channel is where a viewer places what follows, so older motion is over too.
            if matches!(val.get("type").and_then(|v| v.as_str()), Some("pointer-button" | "pointer-motion-absolute")) {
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
        if let Some(message) = serde_json::from_str::<serde_json::Value>(text).ok().filter(FingerInput::owns) {
            let checked = self.fingers.lock().unwrap_or_else(|e| e.into_inner()).accept(&message);
            let mut src = self.source.lock().await;
            for event in checked {
                if let Err(e) = src.handle_raw_input(&event.to_string()).await {
                    warn!(sessionId = %self.session_id, "Source input handler error: {}", e);
                    return None;
                }
            }
        } else {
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
            // The motion that led here goes over the other channel. When the button overtakes it, that
            // motion is dropped as old, so the button brings the pointer to its place itself.
            if let Some(place) = place_of_button(text) {
                if let Err(e) = src.handle_raw_input(&place.to_string()).await {
                    warn!(sessionId = %self.session_id, "Source input handler error: {}", e);
                    return None;
                }
            }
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
        let begun = self.fingers.lock().unwrap_or_else(|e| e.into_inner()).release();
        let mut src = self.source.lock().await;
        for value in begun.into_iter().chain(pressed.drain().map(|(_, value)| value)) {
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

/// Where a button was pressed or let go, as the motion to make first. None without a position: a
/// touchpad's button works where the pointer is.
fn place_of_button(text: &str) -> Option<serde_json::Value> {
    let message = serde_json::from_str::<serde_json::Value>(text).ok()?;
    if message.get("type")?.as_str()? != "pointer-button" { return None; }
    let part = |name: &str| message.get(name)?.as_f64().filter(|n| (0.0..=1.0).contains(n));
    let mut place = serde_json::json!({
        "type": "pointer-motion-absolute", "normalizedX": part("normalizedX")?, "normalizedY": part("normalizedY")?
    });
    // A virtual machine's screen takes them in pixels.
    for name in ["x", "y", "targetWidth", "targetHeight"] {
        if let Some(value) = message.get(name).filter(|value| value.is_number()) { place[name] = value.clone(); }
    }
    Some(place)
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
    let kind = value.get("type").and_then(|v| v.as_str());
    // Both kinds are complete in themselves (a position, or totals), so the latest is enough.
    if !matches!(kind, Some("pointer-motion-absolute" | "pointer-motion-relative")) { return; }
    let sequence = value.get("inputSequence").and_then(|v| v.as_u64());
    if kind == Some("pointer-motion-relative") && sequence.is_none() { return; }
    sender.send_if_modified(|slot| {
        let previous = slot.as_ref().and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .filter(|value| value.get("type").and_then(|v| v.as_str()) == kind)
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
    use crate::control::protocol::DisplayTarget;
    use crate::session::capabilities::SourceCapabilities;
    use crate::source::traits::SourceError;

    /// Records what would reach appmage-remote-inputd.
    struct Recorder(Arc<std::sync::Mutex<Vec<serde_json::Value>>>);

    #[async_trait::async_trait]
    impl StreamSource for Recorder {
        fn id(&self) -> &str { "test" }
        fn source_type(&self) -> &str { "shadow" }
        fn capabilities(&self) -> SourceCapabilities { SourceCapabilities::shadow_default() }
        async fn start(&mut self, _: &crate::runtime::GlibBridge) -> Result<(), SourceError> { Ok(()) }
        async fn stop(&mut self) -> Result<(), SourceError> { Ok(()) }
        async fn apply_display_target(&mut self, _: &DisplayTarget) -> Result<(), SourceError> { Ok(()) }
        async fn handle_input(&mut self, _: &crate::input::protocol::InputMessage) -> Result<(), SourceError> { Ok(()) }
        fn build_pipeline_desc(&mut self, _: &str, _: &DisplayTarget) -> Result<String, SourceError> { Ok(String::new()) }
        async fn handle_raw_input(&mut self, text: &str) -> Result<(), SourceError> {
            self.0.lock().unwrap().push(serde_json::from_str(text).unwrap());
            Ok(())
        }
    }

    fn dispatcher() -> (DataChannelDispatcher, Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
        let source: Box<dyn StreamSource> = Box::new(Recorder(sent.clone()));
        (DataChannelDispatcher::new("test".into(), Arc::new(Mutex::new(source))), sent)
    }

    #[tokio::test]
    async fn touchpad_totals_survive_a_full_slot_and_an_overtaking_click() {
        let (dispatcher, sent) = dispatcher();
        let (_keys, motion, mut receiver) = input_mailbox();
        for sequence in 1..=50 {
            queue_motion(&motion, format!(r#"{{"type":"pointer-motion-relative","totalX":{},"totalY":0.25,"inputSequence":{sequence}}}"#, sequence as f64 * 0.5));
        }
        let (_, newest) = tokio::time::timeout(std::time::Duration::from_secs(5), receiver.next()).await.expect("motion is queued").unwrap();
        // The click was made after this motion and arrived before it.
        dispatcher.handle_input_message(r#"{"type":"pointer-button","button":0,"state":"down","inputSequence":51}"#).await;
        dispatcher.handle_pointer_message(&newest).await;
        let last = sent.lock().unwrap().last().cloned();
        assert_eq!(last, Some(serde_json::json!({"type":"pointer-motion-relative","dx":25.0,"dy":0.25})));

        dispatcher.pointer_channel_opened();
        dispatcher.handle_pointer_message(r#"{"type":"pointer-motion-relative","totalX":3,"totalY":0,"inputSequence":1}"#).await;
        assert_eq!(sent.lock().unwrap().last().unwrap()["dx"], 3.0, "a new channel counts from zero");
    }

    /// What reaches the pointer, in short: motion with its place, button with its state.
    fn pointer_story(sent: &[serde_json::Value]) -> Vec<String> {
        sent.iter().map(|m| match m["type"].as_str() {
            Some("pointer-motion-absolute") => format!("to {}", m["normalizedX"]),
            _ => format!("{} {}", m["button"], m["state"].as_str().unwrap_or("?")),
        }).collect()
    }

    fn button(state: &str, x: f64, sequence: u64) -> String {
        serde_json::json!({ "type": "pointer-button", "button": 0, "state": state, "normalizedX": x, "normalizedY": 0.5, "inputSequence": sequence }).to_string()
    }

    fn motion(x: f64, sequence: u64) -> String {
        serde_json::json!({ "type": "pointer-motion-absolute", "normalizedX": x, "normalizedY": 0.5, "inputSequence": sequence }).to_string()
    }

    #[tokio::test]
    async fn a_tap_that_overtakes_its_motion_presses_where_it_was_made() {
        let (dispatcher, sent) = dispatcher();
        dispatcher.handle_pointer_message(&motion(0.1, 1)).await;
        // Motion 2 went to 0.8; the press and the release overtook it.
        dispatcher.handle_input_message(&button("down", 0.8, 3)).await;
        dispatcher.handle_input_message(&button("up", 0.8, 4)).await;
        dispatcher.handle_pointer_message(&motion(0.8, 2)).await;
        assert_eq!(pointer_story(&sent.lock().unwrap()), ["to 0.1", "to 0.8", "0 down", "to 0.8", "0 up"]);
    }

    #[tokio::test]
    async fn a_drag_begins_and_ends_at_its_own_places_when_motion_is_late_or_lost() {
        let (dispatcher, sent) = dispatcher();
        dispatcher.handle_input_message(&button("down", 0.2, 2)).await;
        dispatcher.handle_pointer_message(&motion(0.2, 1)).await;
        dispatcher.handle_pointer_message(&motion(0.4, 3)).await;
        // 0.6 was lost.
        dispatcher.handle_input_message(&button("up", 0.6, 5)).await;
        assert_eq!(pointer_story(&sent.lock().unwrap()), ["to 0.2", "0 down", "to 0.4", "to 0.6", "0 up"]);
    }

    #[tokio::test]
    async fn a_button_without_a_usable_position_works_where_the_pointer_is() {
        for place in ["", r#","normalizedX":0.5"#, r#","normalizedX":7,"normalizedY":0.5"#, r#","normalizedX":"0.5","normalizedY":0.5"#] {
            let (dispatcher, sent) = dispatcher();
            dispatcher.handle_input_message(&format!(r#"{{"type":"pointer-button","button":0,"state":"down"{place}}}"#)).await;
            assert_eq!(pointer_story(&sent.lock().unwrap()), ["0 down"], "{place}");
        }
    }

    #[tokio::test]
    async fn a_lost_viewer_ends_its_finger_scroll() {
        let (dispatcher, sent) = dispatcher();
        let ack = dispatcher.handle_input_message(r#"{"type":"scroll","source":"finger","phase":"update","dx":0,"dy":7.5,"inputSequence":4,"clientSentAt":1.0}"#).await;
        assert!(ack.is_some());
        dispatcher.handle_input_message(r#"{"type":"scroll","source":"finger","phase":"update","dx":0,"dy":"7"}"#).await;
        dispatcher.release_inputs().await;
        dispatcher.release_inputs().await;
        let phases: Vec<_> = sent.lock().unwrap().iter().map(|m| (m["phase"].clone(), m["dy"].clone())).collect();
        assert_eq!(phases, vec![("update".into(), 7.5.into()), ("end".into(), serde_json::Value::Null)]);
    }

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
