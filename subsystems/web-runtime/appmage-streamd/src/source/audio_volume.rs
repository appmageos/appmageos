//! Mirror the captured sink's volume, which monitor PCM normally bypasses.
use gstreamer::prelude::*;
use serde_json::Value;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tracing::warn;

fn command(server: Option<&str>) -> Command {
    let mut cmd = Command::new("pactl");
    cmd.kill_on_drop(true).env("LC_ALL", "C").stdin(Stdio::null()).stderr(Stdio::null());
    // kill_on_drop does not run when streamd exits or is killed: the kernel ends the child
    // with its parent instead (an orphaned `pactl subscribe` per killed worker, 2026-12-04).
    // SAFETY: prctl is async-signal-safe and touches only the child being started.
    unsafe {
        cmd.pre_exec(|| {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    if let Some(server) = server { cmd.env("PULSE_SERVER", server); }
    cmd
}

fn sink_gain(sinks: &Value, name: &str) -> Option<(f64, bool)> {
    let arr = sinks.as_array()?;
    let sink = arr.iter().find(|s| s["name"].as_str() == Some(name))
        .or_else(|| if name == "@DEFAULT_SINK@" { arr.first() } else { None })?;
    let muted = sink["mute"].as_bool()?;
    let props = &sink["properties"];
    let already_scaled = props["monitor.channel-volumes"].as_bool() == Some(true)
        || props["monitor.channel-volumes"].as_str() == Some("true");
    if already_scaled { return Some((1.0, muted)); }
    let volumes = sink["volume"].as_object()?;
    if volumes.is_empty() { return None; }
    let mut gain = 0.0;
    for channel in volumes.values() {
        // PulseAudio's UI scale is cubic; 50% corresponds to linear gain 0.125.
        gain += (channel["value"].as_u64()? as f64 / 65536.0).powi(3);
    }
    Some(((gain / volumes.len() as f64).clamp(0.0, 10.0), muted))
}

async fn refresh(element: &gstreamer::Element, server: Option<&str>, sink: &str) {
    let result = tokio::time::timeout(Duration::from_secs(2),
        command(server).args(["-f", "json", "list", "sinks"]).output()).await;
    let state = result.ok().and_then(Result::ok)
        .filter(|out| out.status.success())
        .and_then(|out| serde_json::from_slice::<Value>(&out.stdout).ok())
        .and_then(|sinks| sink_gain(&sinks, sink));
    if let Some((gain, muted)) = state {
        element.set_property("volume", gain);
        element.set_property("mute", muted);
    } else {
        warn!(sink, "Cannot read captured sink volume; falling back to unmuted full volume");
        element.set_property("volume", 1.0);
        element.set_property("mute", false);
    }
}

pub fn watch(element: gstreamer::Element, server: Option<String>, sink: String) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let child = command(server.as_deref()).arg("subscribe").stdout(Stdio::piped()).spawn();
            if let Ok(mut child) = child {
                let mut lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
                refresh(&element, server.as_deref(), &sink).await;
                while let Ok(Some(line)) = lines.next_line().await {
                    if line.contains(" on sink #") || line.contains(" on server #") {
                        refresh(&element, server.as_deref(), &sink).await;
                    }
                }
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
            element.set_property("volume", 1.0);
            element.set_property("mute", false);
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn monitor_gain_tracks_cubic_volume_mute_and_existing_scaling() {
        let mut sinks = serde_json::json!([{"name":"speaker","mute":false,
            "volume":{"left":{"value":32768},"right":{"value":32768}},"properties":{}}]);
        assert_eq!(sink_gain(&sinks, "speaker"), Some((0.125, false)));
        sinks[0]["mute"] = true.into();
        assert_eq!(sink_gain(&sinks, "speaker"), Some((0.125, true)));
        sinks[0]["properties"]["monitor.channel-volumes"] = "true".into();
        assert_eq!(sink_gain(&sinks, "speaker"), Some((1.0, true)));
        assert_eq!(sink_gain(&sinks, "missing"), None);
    }

    #[tokio::test]
    #[ignore = "requires a running development PulseAudio/PipeWire session"]
    async fn live_sink_events_update_remote_volume_and_mute() {
        gstreamer::init().unwrap();
        let sink = format!("appmage_stream_volume_test_{}", std::process::id());
        let output = command(None).args(["load-module", "module-null-sink", &format!("sink_name={sink}")]).output().await.unwrap();
        assert!(output.status.success());
        let module = String::from_utf8(output.stdout).unwrap().trim().to_string();
        let volume = gstreamer::ElementFactory::make("volume").build().unwrap();
        let task = watch(volume.clone(), None, sink.clone());
        let mut observed = Vec::new();
        for (level, mute, expected) in [("100%", "0", 1.0), ("50%", "0", 0.125), ("50%", "1", 0.125)] {
            let _ = command(None).args(["set-sink-volume", &sink, level]).output().await;
            let _ = command(None).args(["set-sink-mute", &sink, mute]).output().await;
            let mut matched = false;
            for _ in 0..40 {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if (volume.property::<f64>("volume") - expected).abs() < 0.001
                    && volume.property::<bool>("mute") == (mute == "1") {
                    matched = true;
                    break;
                }
            }
            observed.push(matched);
        }
        task.abort();
        let _ = task.await;
        let _ = command(None).args(["unload-module", &module]).output().await;
        assert_eq!(observed, vec![true, true, true]);
    }

}
