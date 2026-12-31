//! Measuring mode: `appmage-streamd --measure-audio mic --measure-audio desktop`.
//!
//! Says how loud each sound source is and keeps nothing: no file, no sound, only numbers on stdout, in the same
//! form as a recording's (`{"event":"level","track":0,"peak":-12.5}`, dB, null for digital silence). The options of
//! the screen recorder use it to show that a microphone is heard before anything is recorded.
//!
//! It holds the microphone open, so it must never outlive the page that asked: it ends at SIGINT/SIGTERM, when its
//! stdin closes (the session server is gone), and after `MAX_RUN` in any case.

use crate::record::{emit, level_event, measuring_chain};
use gstreamer as gst;
use gstreamer::prelude::*;
use serde_json::json;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Longer than anyone looks at the options; a forgotten measurement ends by itself.
const MAX_RUN: Duration = Duration::from_secs(600);

/// One pipeline for each source, so that a missing microphone does not end the measuring of the other one.
fn start(spec: &str, track: usize) -> Result<gst::Pipeline, String> {
    let pipeline = gst::parse::launch(&measuring_chain(spec, track)?)
        .map_err(|e| e.to_string())?
        .downcast::<gst::Pipeline>()
        .map_err(|_| "not a pipeline".to_string())?;
    if pipeline.set_state(gst::State::Playing).is_err() {
        let _ = pipeline.set_state(gst::State::Null);
        return Err("the source did not start".into());
    }
    Ok(pipeline)
}

pub async fn run(sources: Vec<String>) -> i32 {
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        tokio::spawn(async move {
            use tokio::signal::unix::{signal, SignalKind};
            let (Ok(mut int), Ok(mut term)) = (signal(SignalKind::interrupt()), signal(SignalKind::terminate()))
            else { return };
            tokio::select! { _ = int.recv() => {}, _ = term.recv() => {} }
            stop.store(true, Ordering::Relaxed);
        });
    }
    {
        let stop = stop.clone();
        std::thread::spawn(move || {
            let mut buffer = [0u8; 64];
            while matches!(std::io::stdin().read(&mut buffer), Ok(n) if n > 0) {}
            stop.store(true, Ordering::Relaxed);
        });
    }
    tokio::task::spawn_blocking(move || measure(&sources, &stop)).await.unwrap_or(2)
}

fn measure(sources: &[String], stop: &AtomicBool) -> i32 {
    let mut running: Vec<(usize, gst::Pipeline)> = Vec::new();
    for (track, spec) in sources.iter().enumerate() {
        match start(spec, track) {
            Ok(pipeline) => running.push((track, pipeline)),
            Err(message) => emit(json!({"event": "trackError", "track": track, "message": message})),
        }
    }
    let began = Instant::now();
    while !running.is_empty() && !stop.load(Ordering::Relaxed) && began.elapsed() < MAX_RUN {
        running.retain(|(track, pipeline)| {
            let Some(bus) = pipeline.bus() else { return false };
            while let Some(msg) = bus.pop() {
                if let Some(event) = level_event(&msg) {
                    emit(event);
                } else if let gst::MessageView::Error(err) = msg.view() {
                    emit(json!({"event": "trackError", "track": track, "message": err.error().to_string()}));
                    let _ = pipeline.set_state(gst::State::Null);
                    return false;
                }
            }
            true
        });
        std::thread::sleep(Duration::from_millis(50));
    }
    let measured = !running.is_empty();
    for (_, pipeline) in &running {
        let _ = pipeline.set_state(gst::State::Null);
    }
    if measured { 0 } else { 2 }
}
