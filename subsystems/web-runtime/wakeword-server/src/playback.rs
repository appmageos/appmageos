//! Is the computer playing anything? The wake word must not hear it: while something plays on the default
//! output, the microphone is read through the echo canceller (its reference is that output), otherwise
//! directly, so the canceller costs nothing while the computer is quiet.
//!
//! Event driven: `pactl subscribe` sleeps until a stream or the default output changes. No polling.

use serde::Deserialize;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

/// How long the canceller stays in use after the last sound ended, so that a row of chimes or the gap
/// between two songs doesn't move the microphone back and forth.
pub const HOLD_AFTER_SOUND: Duration = Duration::from_secs(3);
/// Stream events arrive in bursts; one look covers a burst.
const SETTLE: Duration = Duration::from_millis(40);

#[derive(Deserialize)]
struct SinkInput {
    sink: u32,
    #[serde(default)]
    corked: bool,
    #[serde(default)]
    properties: std::collections::HashMap<String, serde_json::Value>,
}

impl SinkInput {
    /// Speech Dispatcher's output modules open their streams when it starts and never pause them,
    /// also with nothing to say. Counting them would keep the canceller running for good.
    fn always_open(&self) -> bool {
        self.properties.get("application.name").and_then(|v| v.as_str()).is_some_and(|n| n.starts_with("speech-dispatcher"))
    }
}

#[derive(Deserialize)]
struct Sink {
    index: u32,
    name: String,
}

/// Whether a stream that is not paused plays into `default_sink`. The arguments are what
/// `pactl --format=json list sink-inputs`, `... list sinks` and `pactl get-default-sink` print.
pub fn plays_on_default(sink_inputs: &str, sinks: &str, default_sink: &str) -> Option<bool> {
    let inputs: Vec<SinkInput> = serde_json::from_str(sink_inputs).ok()?;
    let sinks: Vec<Sink> = serde_json::from_str(sinks).ok()?;
    let default = sinks.iter().find(|s| s.name == default_sink.trim())?.index;
    Some(inputs.iter().any(|i| i.sink == default && !i.corked && !i.always_open()))
}

/// Whether an event line of `pactl subscribe` can change the answer.
pub fn matters(line: &str) -> bool {
    line.contains(" on sink-input #") || line.contains(" on server")
}

async fn pactl(args: &[&str]) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new("pactl").args(args).env("LC_ALL", "C.UTF-8").kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn playing_now() -> Option<bool> {
    let inputs = pactl(&["--format=json", "list", "sink-inputs"]).await?;
    let sinks = pactl(&["--format=json", "list", "sinks"]).await?;
    let default = pactl(&["get-default-sink"]).await?;
    plays_on_default(&inputs, &sinks, &default)
}

/// Turns "playing right now" into what the microphone follows: on at once, off after the hold.
pub async fn follow(mut now: watch::Receiver<bool>, held: watch::Sender<bool>) {
    loop {
        if *now.borrow_and_update() {
            let _ = held.send_if_modified(|v| !std::mem::replace(v, true));
            if now.changed().await.is_err() {
                return;
            }
        } else {
            match tokio::time::timeout(HOLD_AFTER_SOUND, now.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return,
                Err(_) => {
                    let _ = held.send_if_modified(|v| std::mem::replace(v, false));
                    if now.changed().await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

/// Keeps `now` up to date for as long as anyone reads it. Without an answer (no sound server yet, no
/// pactl) it says "quiet", which is the behaviour without this watcher.
pub async fn watch_playback(now: watch::Sender<bool>) {
    while !now.is_closed() {
        let child = Command::new("pactl")
            .arg("subscribe")
            .env("LC_ALL", "C.UTF-8")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        if let Ok(mut child) = child {
            let Some(out) = child.stdout.take() else { return };
            let mut lines = BufReader::new(out).lines();
            // Subscribed first, then looked: a sound that starts in between is not missed.
            let mut look = true;
            loop {
                if look {
                    tokio::time::sleep(SETTLE).await;
                    if let Some(playing) = playing_now().await {
                        now.send_if_modified(|v| std::mem::replace(v, playing) != playing);
                    }
                }
                match lines.next_line().await {
                    Ok(Some(line)) => look = matters(&line),
                    _ => break,
                }
            }
        }
        now.send_if_modified(|v| std::mem::replace(v, false));
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SINKS: &str = r#"[{"index":51,"name":"alsa_output.speaker"},{"index":60,"name":"hdmi"}]"#;

    fn playing(inputs: &str) -> Option<bool> {
        plays_on_default(inputs, SINKS, "alsa_output.speaker\n")
    }

    #[test]
    fn a_running_stream_on_the_default_output_counts() {
        assert_eq!(playing(r#"[{"index":7,"sink":51,"corked":false}]"#), Some(true));
    }

    #[test]
    fn speech_dispatchers_idle_streams_do_not_count() {
        let idle = r#"[{"index":1,"sink":51,"corked":false,"properties":{"application.name":"speech-dispatcher-dummy"}},
            {"index":2,"sink":51,"corked":false,"properties":{"application.name":"speech-dispatcher-espeak-ng"}}]"#;
        assert_eq!(playing(idle), Some(false));
        let music = r#"[{"index":3,"sink":51,"corked":false,"properties":{"application.name":"shell"}}]"#;
        assert_eq!(playing(music), Some(true));
    }

    #[test]
    fn nothing_a_paused_stream_and_another_output_do_not() {
        assert_eq!(playing("[]"), Some(false));
        assert_eq!(playing(r#"[{"index":7,"sink":51,"corked":true}]"#), Some(false));
        assert_eq!(playing(r#"[{"index":7,"sink":60,"corked":false}]"#), Some(false));
    }

    #[test]
    fn only_stream_and_server_events_are_looked_at() {
        assert!(matters("Event 'new' on sink-input #12"));
        assert!(matters("Event 'change' on server #0"));
        assert!(!matters("Event 'new' on source-output #13"));
        assert!(!matters("Event 'change' on client #13"));
    }

    #[tokio::test(start_paused = true)]
    async fn on_at_once_and_off_only_after_the_hold() {
        let (now, now_rx) = watch::channel(false);
        let (held, held_rx) = watch::channel(false);
        tokio::spawn(follow(now_rx, held));
        let settle = || tokio::time::sleep(Duration::from_millis(1));
        now.send(true).unwrap();
        settle().await;
        assert!(*held_rx.borrow());
        // two chimes with a short gap: the microphone stays where it is
        now.send(false).unwrap();
        tokio::time::sleep(HOLD_AFTER_SOUND / 2).await;
        assert!(*held_rx.borrow());
        now.send(true).unwrap();
        settle().await;
        now.send(false).unwrap();
        tokio::time::sleep(HOLD_AFTER_SOUND + Duration::from_millis(10)).await;
        assert!(!*held_rx.borrow());
    }
}
