//! Remote clipboard (text) over the `appmage-clipboard` DataChannel.
//!
//! The browser sends `{"type":"clipboard-text","text":...}` when the person pastes or presses
//! "Send clipboard" (a user gesture there: the page never reads the browser clipboard on its own).
//! The text goes into the remote Wayland session with `wl-copy`. The other way, the session's
//! clipboard is read with `wl-paste` once a second while the channel is open, and a change is
//! sent to the browser. Both directions cap text at 1 MiB. This restores what the Python
//! media worker (remote-sessiond/media_worker.py) did before streamd replaced it: streamd only
//! logged clipboard messages (found 2026-12-08).
//!
//! The commands run in the session's own scope (the user-scope streamd for shadow and private
//! desktops), so the session's `WAYLAND_DISPLAY` is enough to reach its clipboard.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;

/// Largest clipboard text carried either way.
pub const MAX_CLIPBOARD_BYTES: usize = 1024 * 1024;

/// The text of a browser clipboard message, or None for anything else (wrong type, too large).
pub fn parse_incoming(text: &str) -> Option<String> {
    if text.len() > MAX_CLIPBOARD_BYTES + 256 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("clipboard-text") {
        return None;
    }
    let body = value.get("text").and_then(|v| v.as_str())?;
    if body.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    Some(body.to_string())
}

/// The message that carries the session's clipboard text to the browser.
pub fn outgoing(text: &str) -> Option<String> {
    if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    serde_json::to_string(&serde_json::json!({ "type": "clipboard-text", "text": text })).ok()
}

/// Environment for the clipboard commands of one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardEnv {
    pub wayland_display: String,
}

/// The Wayland display for clipboard commands: the session's own, else this process's
/// `WAYLAND_DISPLAY`, else the first `wayland-N` socket in `XDG_RUNTIME_DIR`.
pub fn resolve_display(session_display: &str) -> Option<String> {
    let trimmed = session_display.trim();
    if !trimmed.is_empty() {
        return Some(trimmed.to_string());
    }
    if let Ok(env) = std::env::var("WAYLAND_DISPLAY") {
        if !env.trim().is_empty() {
            return Some(env);
        }
    }
    let runtime = std::env::var("XDG_RUNTIME_DIR").ok()?;
    let mut names: Vec<String> = std::fs::read_dir(runtime).ok()?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with("wayland-") && !n.ends_with(".lock") && n[8..].chars().all(|c| c.is_ascii_digit()))
        .collect();
    names.sort();
    names.into_iter().next()
}

/// Put text on the session clipboard. `wl-copy` forks a server that keeps the selection; its
/// stdout/stderr are not captured so the call returns as soon as the copy is set.
pub async fn write(env: &ClipboardEnv, text: &str) -> Result<(), String> {
    let mut child = tokio::process::Command::new("wl-copy")
        .args(["--type", "text/plain;charset=utf-8"])
        .env("WAYLAND_DISPLAY", &env.wayland_display)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("wl-copy: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes()).await.map_err(|e| format!("wl-copy stdin: {e}"))?;
        drop(stdin);
    }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .map_err(|_| "wl-copy timed out".to_string())?
        .map_err(|e| format!("wl-copy: {e}"))?;
    if status.success() { Ok(()) } else { Err(format!("wl-copy exited with {status}")) }
}

/// Read the session clipboard as text; None when it is empty, not text, or unreadable.
pub async fn read(env: &ClipboardEnv) -> Option<String> {
    let mut command = tokio::process::Command::new("wl-paste");
    command
        .args(["--no-newline", "--type", "text"])
        .env("WAYLAND_DISPLAY", &env.wayland_display)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await.ok()?.ok()?;
    if !output.status.success() || output.stdout.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    String::from_utf8(output.stdout).ok().filter(|s| !s.is_empty())
}

/// Tracks the last text seen either way so a text the browser just sent is not echoed back.
#[derive(Debug, Default)]
pub struct ClipboardEcho {
    last: Option<String>,
}

impl ClipboardEcho {
    /// Remember text that is now on the session clipboard (from the browser or already sent).
    pub fn note(&mut self, text: &str) {
        self.last = Some(text.to_string());
    }

    /// True when `current` is new and should go to the browser.
    pub fn changed(&mut self, current: &str) -> bool {
        if self.last.as_deref() == Some(current) {
            return false;
        }
        self.last = Some(current.to_string());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_clipboard_text() {
        assert_eq!(parse_incoming(r#"{"type":"clipboard-text","text":"héllo"}"#).as_deref(), Some("héllo"));
        assert_eq!(parse_incoming(r#"{"type":"key","text":"x"}"#), None);
        assert_eq!(parse_incoming("not json"), None);
        let big = format!(r#"{{"type":"clipboard-text","text":"{}"}}"#, "a".repeat(MAX_CLIPBOARD_BYTES + 1));
        assert_eq!(parse_incoming(&big), None);
    }

    #[test]
    fn outgoing_round_trips_and_skips_empty() {
        let msg = outgoing("a \"quoted\" line\nnext").unwrap();
        assert_eq!(parse_incoming(&msg).as_deref(), Some("a \"quoted\" line\nnext"));
        assert_eq!(outgoing(""), None);
    }

    #[test]
    fn session_display_wins() {
        assert_eq!(resolve_display(" wayland-3 ").as_deref(), Some("wayland-3"));
    }

    #[test]
    fn echo_suppresses_what_the_browser_sent() {
        let mut echo = ClipboardEcho::default();
        echo.note("from browser");
        assert!(!echo.changed("from browser"));
        assert!(echo.changed("copied on the machine"));
        assert!(!echo.changed("copied on the machine"));
    }
}
