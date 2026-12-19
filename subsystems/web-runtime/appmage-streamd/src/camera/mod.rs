//! Phone camera ingress: a MageLink phone's camera track, received over the remote
//! session's WebRTC peer, becomes a PipeWire camera on this machine (a `Video/Source` node with
//! `media.role=Camera`), so the person's apps (browsers, video calls, OBS, the camera portal)
//! can use it. No kernel module (v4l2loopback) is involved.
//!
//! Consent and indicator. Nothing from the phone reaches the machine's apps until the person at
//! the machine allows it:
//! 1. The phone's camera m-line is linked to a private drain (no PipeWire node exists).
//! 2. On the first camera frame, streamd asks the person's session over a user-only socket
//!    (`$XDG_RUNTIME_DIR/appmage-remote-camera/camera.sock`, served by system-ui-server's
//!    RemoteCameraService, which shows a humanOnly system dialog). No socket or any failure
//!    means no.
//! 3. On allow, the track is decoded into the PipeWire node. The socket connection stays open
//!    as the lease: while it is open the machine's panel shows the camera indicator, and
//!    closing it (stop, peer gone, streamd crash) ends the indicator.
//! 4. The phone is told `camera-state` asking/live/denied/stopped and shows its own indicator.
//!    Only the phone's next `camera-start` asks again (after a stop or a refusal).

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gstreamer::prelude::*;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::webrtc::signaling::SignalingMessage;

/// How long the person at the machine has to answer.
const ASK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

pub type Lease = Box<dyn std::any::Any + Send>;
pub type SinkFactory = Arc<dyn Fn() -> Result<gstreamer::Element, String> + Send + Sync>;

#[derive(Debug, Clone)]
pub struct ConsentRequest {
    pub session_id: String,
    pub codec: String,
}

/// Asks the machine's person. Ok(lease) = allowed; the lease is held while the camera is live.
#[async_trait::async_trait]
pub trait CameraConsent: Send + Sync {
    async fn request(&self, request: ConsentRequest) -> Result<Lease, String>;
}

/// The person's session answers on a user-only socket (RemoteCameraService).
pub struct SocketConsent {
    pub path: PathBuf,
}

impl SocketConsent {
    /// The session's socket, when this process runs in a person's session (shadow desktops).
    pub fn for_session() -> Option<Self> {
        let runtime = std::env::var_os("XDG_RUNTIME_DIR")?;
        Some(Self { path: PathBuf::from(runtime).join("appmage-remote-camera").join("camera.sock") })
    }
}

#[async_trait::async_trait]
impl CameraConsent for SocketConsent {
    async fn request(&self, request: ConsentRequest) -> Result<Lease, String> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let mut stream = tokio::net::UnixStream::connect(&self.path).await
            .map_err(|e| format!("no one can answer on this machine ({e})"))?;
        let line = serde_json::json!({ "t": "camera-request", "sessionId": request.session_id, "codec": request.codec }).to_string() + "\n";
        stream.write_all(line.as_bytes()).await.map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(stream);
        let mut answer = String::new();
        tokio::time::timeout(ASK_TIMEOUT, reader.read_line(&mut answer)).await
            .map_err(|_| "no answer at the machine".to_string())?
            .map_err(|e| e.to_string())?;
        parse_answer(&answer)?;
        Ok(Box::new(reader.into_inner()))
    }
}

/// `{"t":"allow"}` -> Ok; anything else is a refusal with its reason.
pub fn parse_answer(line: &str) -> Result<(), String> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).map_err(|_| "no answer at the machine".to_string())?;
    match value.get("t").and_then(|v| v.as_str()) {
        Some("allow") => Ok(()),
        _ => Err(value.get("reason").and_then(|v| v.as_str()).unwrap_or("The machine did not allow the camera.").to_string()),
    }
}

/// Shadow sessions run in the person's own session, where the consent socket lives.
pub fn ingress_supported(source_type: &str) -> bool {
    source_type == "shadow" && SocketConsent::for_session().is_some()
}

/// The PipeWire camera node the person's apps see.
pub fn pipewire_camera_sink(session_id: &str) -> SinkFactory {
    let node = format!("appmage-phone-camera-{}", session_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(12).collect::<String>());
    Arc::new(move || {
        let props = gstreamer::Structure::builder("props")
            .field("media.class", "Video/Source")
            .field("media.role", "Camera")
            .field("node.name", node.as_str())
            .field("node.description", "Phone camera (MageLink)")
            .field("node.nick", "Phone camera")
            .field("device.api", "appmage-remote")
            .build();
        gstreamer::ElementFactory::make("pipewiresink")
            .property_from_str("mode", "provide")
            .property("client-name", "appmage-phone-camera")
            .property("stream-properties", props)
            .property("sync", false)
            .build()
            .map_err(|e| format!("pipewiresink: {e}"))
    })
}

/// Depayloader and decoder for the phone's codec (the client prefers VP8).
pub fn decoder_description(encoding: &str) -> Option<&'static str> {
    match encoding.to_ascii_uppercase().as_str() {
        "VP8" => Some("rtpvp8depay request-keyframe=true wait-for-keyframe=true ! vp8dec"),
        "VP9" => Some("rtpvp9depay request-keyframe=true wait-for-keyframe=true ! vp9dec"),
        "H264" => Some("rtph264depay request-keyframe=true wait-for-keyframe=true ! h264parse ! avdec_h264"),
        _ => None,
    }
}

#[derive(Default)]
struct Track {
    pad: Option<gstreamer::Pad>,
    drain: Option<gstreamer::Element>,
    branch: Option<gstreamer::Bin>,
    lease: Option<Lease>,
    asking: bool,
}

pub struct CameraIngress {
    session_id: String,
    pipeline: glib::WeakRef<gstreamer::Pipeline>,
    consent: Arc<dyn CameraConsent>,
    make_sink: SinkFactory,
    signals: Arc<tokio::sync::Mutex<Option<mpsc::Sender<SignalingMessage>>>>,
    handle: tokio::runtime::Handle,
    track: Mutex<Track>,
}

impl CameraIngress {
    pub fn new(
        session_id: String,
        pipeline: &gstreamer::Pipeline,
        consent: Arc<dyn CameraConsent>,
        make_sink: SinkFactory,
        signals: Arc<tokio::sync::Mutex<Option<mpsc::Sender<SignalingMessage>>>>,
        handle: tokio::runtime::Handle,
    ) -> Arc<Self> {
        Arc::new(Self { session_id, pipeline: pipeline.downgrade(), consent, make_sink, signals, handle, track: Mutex::new(Track::default()) })
    }

    /// Claims a peer's incoming video track (the phone camera). Connect before the generic
    /// drain so the camera pad is never left to it.
    pub fn attach(self: &Arc<Self>, webrtc: &gstreamer::Element) {
        let this = Arc::downgrade(self);
        webrtc.connect_pad_added(move |_, pad| {
            if pad.direction() != gstreamer::PadDirection::Src || pad.is_linked() { return; }
            let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
            if caps.structure(0).and_then(|s| s.get::<&str>("media").ok()) != Some("video") { return; }
            if let Some(this) = this.upgrade() { this.claim(pad); }
        });
        let this = Arc::downgrade(self);
        webrtc.connect_pad_removed(move |_, pad| {
            if let Some(this) = this.upgrade() { this.release_pad(pad); }
        });
    }

    fn claim(self: &Arc<Self>, pad: &gstreamer::Pad) {
        let Some(pipeline) = self.pipeline.upgrade() else { return };
        let drain = match gstreamer::ElementFactory::make("fakesink").property("sync", false).property("async", false).build() {
            Ok(drain) => drain,
            Err(e) => { warn!(sessionId = %self.session_id, error = %e, "No drain for the phone camera"); return; }
        };
        if pipeline.add(&drain).is_err() || drain.sync_state_with_parent().is_err() { return; }
        if let Err(e) = pad.link(&drain.static_pad("sink").unwrap()) {
            warn!(sessionId = %self.session_id, error = ?e, "Could not hold the phone camera track");
            let _ = pipeline.remove(&drain);
            return;
        }
        {
            let mut track = self.track.lock().unwrap();
            track.pad = Some(pad.clone());
            track.drain = Some(drain);
        }
        info!(sessionId = %self.session_id, "Phone camera track held; waiting for its first frame");
        self.arm(pad);
    }

    /// The first frame of a (re)started camera asks the person at the machine.
    fn arm(self: &Arc<Self>, pad: &gstreamer::Pad) {
        let this = Arc::downgrade(self);
        pad.add_probe(gstreamer::PadProbeType::BUFFER, move |pad, _| {
            if let Some(this) = this.upgrade() { this.ask(pad.clone()); }
            gstreamer::PadProbeReturn::Remove
        });
    }

    fn ask(self: &Arc<Self>, pad: gstreamer::Pad) {
        {
            let mut track = self.track.lock().unwrap();
            if track.asking || track.branch.is_some() { return; }
            track.asking = true;
        }
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        let codec = caps.structure(0).and_then(|s| s.get::<&str>("encoding-name").ok()).unwrap_or("").to_string();
        let this = self.clone();
        self.handle.spawn(async move {
            this.notify("asking", "").await;
            let request = ConsentRequest { session_id: this.session_id.clone(), codec: codec.clone() };
            let answer = this.consent.request(request).await;
            this.track.lock().unwrap().asking = false;
            match answer {
                Ok(lease) => match this.go_live(&pad, &codec, lease) {
                    Ok(()) => this.notify("live", "").await,
                    Err(e) => {
                        warn!(sessionId = %this.session_id, error = %e, "Phone camera could not start");
                        this.notify("denied", &e).await;
                    }
                },
                Err(reason) => {
                    info!(sessionId = %this.session_id, %reason, "Phone camera not allowed");
                    this.notify("denied", &reason).await;
                    // Only a new start from the phone (camera-start) asks again: no prompt spam.
                }
            }
        });
    }

    fn go_live(&self, pad: &gstreamer::Pad, codec: &str, lease: Lease) -> Result<(), String> {
        let pipeline = self.pipeline.upgrade().ok_or("session ended")?;
        let decode = decoder_description(codec).ok_or_else(|| format!("unsupported camera codec {codec}"))?;
        let branch = gstreamer::parse::bin_from_description(
            &format!("queue name=camin max-size-buffers=30 leaky=downstream ! {decode} ! videoconvert ! videoscale ! video/x-raw,format=I420 ! queue max-size-buffers=2 leaky=downstream name=camout"),
            false,
        ).map_err(|e| e.to_string())?;
        let sink = (self.make_sink)()?;
        branch.add(&sink).map_err(|e| e.to_string())?;
        branch.by_name("camout").unwrap().link(&sink).map_err(|e| e.to_string())?;
        let first = branch.by_name("camin").ok_or("no branch input")?;
        let ghost = gstreamer::GhostPad::with_target(&first.static_pad("sink").ok_or("no branch sink")?).map_err(|e| e.to_string())?;
        branch.add_pad(&ghost).map_err(|e| e.to_string())?;
        pipeline.add(&branch).map_err(|e| e.to_string())?;
        branch.sync_state_with_parent().map_err(|e| e.to_string())?;
        let target = branch.static_pad("sink").unwrap();
        self.relink(pad, &target);
        // Ask the phone for a keyframe now instead of waiting for its next one.
        let _ = target.send_event(gstreamer_video::UpstreamForceKeyUnitEvent::builder().all_headers(true).build());
        let mut track = self.track.lock().unwrap();
        track.branch = Some(branch);
        track.lease = Some(lease);
        info!(sessionId = %self.session_id, codec, "Phone camera is live on this machine");
        Ok(())
    }

    /// Moves `pad` to `target` between two buffers.
    fn relink(&self, pad: &gstreamer::Pad, target: &gstreamer::Pad) {
        let target = target.clone();
        pad.add_probe(gstreamer::PadProbeType::BLOCK_DOWNSTREAM | gstreamer::PadProbeType::IDLE, move |pad, _| {
            if let Some(peer) = pad.peer() { let _ = pad.unlink(&peer); }
            let _ = pad.link(&target);
            gstreamer::PadProbeReturn::Remove
        });
    }

    /// The phone (re)started its camera (signal `camera-start`): its next frame asks again.
    pub fn start(self: &Arc<Self>) {
        let pad = {
            let track = self.track.lock().unwrap();
            if track.asking || track.branch.is_some() { return; }
            track.pad.clone()
        };
        if let Some(pad) = pad { self.arm(&pad); }
    }

    /// The phone stopped its camera: remove the PipeWire node, end the lease (indicator off).
    pub async fn stop(self: &Arc<Self>) {
        let (pad, drain, branch, lease) = {
            let mut track = self.track.lock().unwrap();
            (track.pad.clone(), track.drain.clone(), track.branch.take(), track.lease.take())
        };
        let Some(branch) = branch else { return };
        if let (Some(pad), Some(drain)) = (pad.as_ref(), drain) {
            self.relink(pad, &drain.static_pad("sink").unwrap());
        }
        self.dispose(branch);
        drop(lease);
        self.notify("stopped", "").await;
        info!(sessionId = %self.session_id, "Phone camera stopped");
    }

    fn release_pad(&self, pad: &gstreamer::Pad) {
        let mut track = self.track.lock().unwrap();
        if track.pad.as_ref() != Some(pad) { return; }
        let old = std::mem::take(&mut *track);
        drop(track);
        if let Some(branch) = old.branch { self.dispose(branch); }
        if let (Some(drain), Some(pipeline)) = (old.drain, self.pipeline.upgrade()) {
            let _ = drain.set_state(gstreamer::State::Null);
            let _ = pipeline.remove(&drain);
        }
        drop(old.lease);
    }

    fn dispose(&self, branch: gstreamer::Bin) {
        let pipeline = self.pipeline.clone();
        std::thread::spawn(move || {
            let _ = branch.set_state(gstreamer::State::Null);
            if let Some(pipeline) = pipeline.upgrade() { let _ = pipeline.remove(&branch); }
        });
    }

    /// The session ends: drop the lease (indicator off). The pipeline goes to NULL with it.
    pub fn shutdown(&self) {
        let old = std::mem::take(&mut *self.track.lock().unwrap());
        drop(old.lease);
    }

    pub fn is_live(&self) -> bool { self.track.lock().unwrap().branch.is_some() }

    async fn notify(&self, state: &str, reason: &str) {
        let sender = self.signals.lock().await.clone();
        if let Some(sender) = sender {
            let _ = sender.send(SignalingMessage::CameraState { state: state.to_string(), reason: reason.to_string() }).await;
        }
    }
}

#[cfg(test)]
mod tests;
