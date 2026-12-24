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
//!
//! The node keeps one size and frame rate for as long as it exists ([`WIDTH`]x[`HEIGHT`]), and
//! the phone's picture is fitted into it with black bars. The phone's own size changes while it
//! sends (libwebrtc lowers and raises it with the bandwidth, and turning the phone swaps width and
//! height), but programs take a camera's size when they list it: WebKitGTK then accepts exactly
//! that size, so one change ended its picture for good.
//!
//! A stop ends the camera after [`RESTART_GRACE`]: switching between the phone's cameras sends
//! `camera-stop` and `camera-start` back to back, and the programs using the camera keep it. A
//! phone that sends nothing for [`SILENCE_LIMIT`] (screen off, network gone) is stopped too.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use gstreamer::prelude::*;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::webrtc::signaling::SignalingMessage;

/// How long the person at the machine has to answer.
const ASK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

pub type Lease = Box<dyn std::any::Any + Send>;
/// Makes the camera's sink; the argument is the name people see.
pub type SinkFactory = Arc<dyn Fn(&str) -> Result<gstreamer::Element, String> + Send + Sync>;

/// The camera node's one size and frame rate.
pub const WIDTH: i32 = 1280;
pub const HEIGHT: i32 = 720;
const FRAMES_PER_SECOND: i32 = 30;
/// A camera started again this soon after a stop is the same camera, still allowed.
const RESTART_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);
/// A live camera without a single packet for this long is over.
const SILENCE_LIMIT: std::time::Duration = std::time::Duration::from_secs(10);
/// The longest phone name taken from the phone.
const MAX_NAME: usize = 64;

/// The camera's name in programs: the phone's own name when it sent one.
pub fn camera_name(phone: Option<&str>) -> String {
    let clean: String = phone.unwrap_or("").chars().map(|c| if c.is_control() { ' ' } else { c }).take(MAX_NAME).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() { "Phone camera".to_string() } else { format!("{clean} camera") }
}

#[derive(Debug, Clone)]
pub struct ConsentRequest {
    pub session_id: String,
    pub codec: String,
}

/// Why the camera did not start: a code the phone can put in its own words, and the reason in English.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: String,
    pub reason: String,
}

impl Refusal {
    fn new(code: &str, reason: impl Into<String>) -> Self { Self { code: code.into(), reason: reason.into() } }
    /// The question never reached the person, so nobody refused.
    fn not_shown(reason: impl Into<String>) -> Self { Self::new("CAMERA_QUESTION_NOT_SHOWN", reason) }
}

/// Asks the machine's person. Ok(lease) = allowed; the lease is held while the camera is live.
#[async_trait::async_trait]
pub trait CameraConsent: Send + Sync {
    async fn request(&self, request: ConsentRequest) -> Result<Lease, Refusal>;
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
    async fn request(&self, request: ConsentRequest) -> Result<Lease, Refusal> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let mut stream = tokio::net::UnixStream::connect(&self.path).await
            .map_err(|e| Refusal::not_shown(format!("no one can answer on this machine ({e})")))?;
        let line = serde_json::json!({ "t": "camera-request", "sessionId": request.session_id, "codec": request.codec }).to_string() + "\n";
        stream.write_all(line.as_bytes()).await.map_err(|e| Refusal::not_shown(e.to_string()))?;
        let mut reader = BufReader::new(stream);
        let mut answer = String::new();
        tokio::time::timeout(ASK_TIMEOUT, reader.read_line(&mut answer)).await
            .map_err(|_| Refusal::new("CAMERA_NOT_ALLOWED", "no answer at the machine"))?
            .map_err(|e| Refusal::not_shown(e.to_string()))?;
        parse_answer(&answer)?;
        Ok(Box::new(reader.into_inner()))
    }
}

/// `{"t":"allow"}` -> Ok; anything else is a refusal with its code and reason. No answer at all
/// (the session's end of the socket went away) means the question ended without one.
pub fn parse_answer(line: &str) -> Result<(), Refusal> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).map_err(|_| Refusal::not_shown("no answer at the machine"))?;
    match value.get("t").and_then(|v| v.as_str()) {
        Some("allow") => Ok(()),
        _ => Err(Refusal::new(
            value.get("code").and_then(|v| v.as_str()).unwrap_or("CAMERA_NOT_ALLOWED"),
            value.get("reason").and_then(|v| v.as_str()).unwrap_or("The machine did not allow the camera."),
        )),
    }
}

/// Shadow sessions run in the person's own session, where the consent socket lives.
pub fn ingress_supported(source_type: &str) -> bool {
    source_type == "shadow" && SocketConsent::for_session().is_some()
}

/// The PipeWire camera node the person's apps see.
pub fn pipewire_camera_sink(session_id: &str) -> SinkFactory {
    let node = format!("appmage-phone-camera-{}", session_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(12).collect::<String>());
    Arc::new(move |name| {
        let props = gstreamer::Structure::builder("props")
            .field("media.class", "Video/Source")
            .field("media.role", "Camera")
            .field("node.name", node.as_str())
            .field("node.description", name)
            .field("node.nick", name)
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
    /// The number of the question the person is being asked.
    asking: Option<u64>,
    /// The phone stopped while the question was open: its answer opens nothing.
    abandoned: bool,
    /// The phone's name, from its `camera-start`.
    phone_name: Option<String>,
    questions: u64,
    /// Counts starts and stops, so a delayed stop can tell that the phone started again.
    turn: u64,
    /// Which live camera this is, so an old silence watch leaves a newer camera alone.
    live: u64,
}

impl Track {
    /// Takes everything that belongs to the peer that left (the answer to its question opens nothing)
    /// and keeps the counters, so its late timers do not act on the next peer's camera.
    fn forget_peer(&mut self) -> Track {
        let next = Track { phone_name: self.phone_name.clone(), questions: self.questions, turn: self.turn + 1, live: self.live + 1, ..Track::default() };
        std::mem::replace(self, next)
    }
}

/// The camera's fixed output, whatever size the decoder gives.
///
/// `drop-allocation` keeps PipeWire's buffers from the decoder. A phone that already sends this size
/// passes every converter untouched, so the decoder would write straight into them, and PipeWire
/// frees them whenever a program opens or closes the camera: that crashed the whole session, or
/// stopped every camera on the machine when PipeWire and the decoder waited for each other.
fn branch_description(decode: &str) -> String {
    format!("queue name=camin max-size-buffers=30 leaky=downstream ! {decode} ! videoconvert \
        ! videoscale add-borders=true ! videorate skip-to-first=true max-duplication-time=500000000 \
        ! video/x-raw,format=I420,width={WIDTH},height={HEIGHT},pixel-aspect-ratio=1/1,framerate={FRAMES_PER_SECOND}/1 \
        ! identity drop-allocation=true silent=true ! queue max-size-buffers=2 leaky=downstream name=camout")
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
        let question = {
            let mut track = self.track.lock().unwrap();
            if track.asking.is_some() || track.branch.is_some() { return; }
            track.questions += 1;
            track.asking = Some(track.questions);
            track.abandoned = false;
            track.questions
        };
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        let codec = caps.structure(0).and_then(|s| s.get::<&str>("encoding-name").ok()).unwrap_or("").to_string();
        let this = self.clone();
        self.handle.spawn(async move {
            this.notify("asking", "", "").await;
            let request = ConsentRequest { session_id: this.session_id.clone(), codec: codec.clone() };
            let answer = this.consent.request(request).await;
            {
                let mut track = this.track.lock().unwrap();
                if track.asking != Some(question) { return; }
                track.asking = None;
                if track.abandoned {
                    info!(sessionId = %this.session_id, "Phone stopped its camera before the answer; nothing is opened");
                    return;
                }
            }
            match answer {
                Ok(lease) => match this.go_live(&pad, &codec, lease) {
                    Ok(()) => this.notify("live", "", "").await,
                    Err(e) => {
                        warn!(sessionId = %this.session_id, error = %e, "Phone camera could not start");
                        this.notify("denied", &e, "CAMERA_FAILED").await;
                    }
                },
                Err(Refusal { code, reason }) => {
                    info!(sessionId = %this.session_id, %code, %reason, "Phone camera not allowed");
                    this.notify("denied", &reason, &code).await;
                    // Only a new start from the phone (camera-start) asks again: no prompt spam.
                }
            }
        });
    }

    fn go_live(self: &Arc<Self>, pad: &gstreamer::Pad, codec: &str, lease: Lease) -> Result<(), String> {
        let pipeline = self.pipeline.upgrade().ok_or("session ended")?;
        let decode = decoder_description(codec).ok_or_else(|| format!("unsupported camera codec {codec}"))?;
        let branch = gstreamer::parse::bin_from_description(&branch_description(decode), false).map_err(|e| e.to_string())?;
        let name = camera_name(self.track.lock().unwrap().phone_name.as_deref());
        let sink = (self.make_sink)(&name)?;
        branch.add(&sink).map_err(|e| e.to_string())?;
        branch.by_name("camout").unwrap().link(&sink).map_err(|e| e.to_string())?;
        let first = branch.by_name("camin").ok_or("no branch input")?;
        let ghost = gstreamer::GhostPad::with_target(&first.static_pad("sink").ok_or("no branch sink")?).map_err(|e| e.to_string())?;
        branch.add_pad(&ghost).map_err(|e| e.to_string())?;
        pipeline.add(&branch).map_err(|e| e.to_string())?;
        branch.sync_state_with_parent().map_err(|e| e.to_string())?;
        let target = branch.static_pad("sink").unwrap();
        let last_packet = Arc::new(Mutex::new(std::time::Instant::now()));
        let seen = last_packet.clone();
        target.add_probe(gstreamer::PadProbeType::BUFFER | gstreamer::PadProbeType::BUFFER_LIST, move |_, _| {
            *seen.lock().unwrap() = std::time::Instant::now();
            gstreamer::PadProbeReturn::Ok
        });
        self.relink(pad, &target, || {});
        ask_for_keyframe(pad);
        let live = {
            let mut track = self.track.lock().unwrap();
            track.branch = Some(branch);
            track.lease = Some(lease);
            track.live += 1;
            track.live
        };
        self.watch_silence(live, last_packet);
        info!(sessionId = %self.session_id, codec, "Phone camera is live on this machine");
        Ok(())
    }

    /// Ends live camera number `live` when the phone has sent nothing for [`SILENCE_LIMIT`].
    fn watch_silence(self: &Arc<Self>, live: u64, last_packet: Arc<Mutex<std::time::Instant>>) {
        let this = Arc::downgrade(self);
        self.handle.spawn(async move {
            loop {
                let quiet = last_packet.lock().unwrap().elapsed();
                if quiet < SILENCE_LIMIT { tokio::time::sleep(SILENCE_LIMIT - quiet).await; }
                let Some(this) = this.upgrade() else { return };
                {
                    let track = this.track.lock().unwrap();
                    if track.live != live || track.branch.is_none() { return; }
                }
                if last_packet.lock().unwrap().elapsed() < SILENCE_LIMIT { continue; }
                warn!(sessionId = %this.session_id, "The phone camera went silent; ending it");
                return this.end().await;
            }
        });
    }

    /// Moves `pad` to `target` between two buffers, then runs `after`.
    fn relink(&self, pad: &gstreamer::Pad, target: &gstreamer::Pad, after: impl FnOnce() + Send + 'static) {
        let target = target.clone();
        let after = Mutex::new(Some(after));
        pad.add_probe(gstreamer::PadProbeType::BLOCK_DOWNSTREAM | gstreamer::PadProbeType::IDLE, move |pad, _| {
            if let Some(peer) = pad.peer() { let _ = pad.unlink(&peer); }
            let _ = pad.link(&target);
            if let Some(after) = after.lock().unwrap().take() { after(); }
            gstreamer::PadProbeReturn::Remove
        });
    }

    /// The phone (re)started its camera (signal `camera-start`): its next frame asks again. A
    /// camera that is still live, or still being asked about, goes on as it is; the phone is told.
    pub async fn start(self: &Arc<Self>, phone_name: Option<&str>) {
        let (pad, state) = {
            let mut track = self.track.lock().unwrap();
            track.turn += 1;
            track.abandoned = false;
            if let Some(name) = phone_name { track.phone_name = Some(name.to_string()); }
            let state = if track.branch.is_some() { Some("live") } else if track.asking.is_some() { Some("asking") } else { None };
            (track.pad.clone(), state)
        };
        match (state, pad) {
            (Some(state), pad) => {
                if let Some(pad) = pad.filter(|_| state == "live") { ask_for_keyframe(&pad); }
                self.notify(state, "", "").await;
            }
            (None, Some(pad)) => self.arm(&pad),
            (None, None) => {}
        }
    }

    /// The phone stopped its camera (signal `camera-stop`). It ends after [`RESTART_GRACE`]
    /// unless the phone starts again before. An open question stays on the screen: a phone that
    /// starts again is still the one it asks about, and otherwise its answer opens nothing.
    pub fn stop(self: &Arc<Self>) {
        let turn = {
            let mut track = self.track.lock().unwrap();
            track.turn += 1;
            track.turn
        };
        let this = self.clone();
        self.handle.spawn(async move {
            tokio::time::sleep(RESTART_GRACE).await;
            {
                let mut track = this.track.lock().unwrap();
                if track.turn != turn { return; }
                track.abandoned = track.asking.is_some();
            }
            this.end().await;
        });
    }

    /// Removes the PipeWire node and ends the lease (indicator off).
    async fn end(self: &Arc<Self>) {
        let (pad, drain, branch, lease) = {
            let mut track = self.track.lock().unwrap();
            (track.pad.clone(), track.drain.clone(), track.branch.take(), track.lease.take())
        };
        let Some(branch) = branch else { return };
        match (pad, drain) {
            // The branch goes only once nothing is pushed into it: a push into a stopped branch
            // returns an error that ends the session's whole incoming transport.
            (Some(pad), Some(drain)) => {
                let this = self.clone();
                self.relink(&pad, &drain.static_pad("sink").unwrap(), move || this.dispose(branch));
            }
            _ => self.dispose(branch),
        }
        drop(lease);
        self.notify("stopped", "", "").await;
        info!(sessionId = %self.session_id, "Phone camera stopped");
    }

    fn release_pad(&self, pad: &gstreamer::Pad) {
        let mut track = self.track.lock().unwrap();
        if track.pad.as_ref() != Some(pad) { return; }
        let old = track.forget_peer();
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
        let old = self.track.lock().unwrap().forget_peer();
        drop(old.lease);
    }

    pub fn is_live(&self) -> bool { self.track.lock().unwrap().branch.is_some() }

    async fn notify(&self, state: &str, reason: &str, code: &str) {
        let sender = self.signals.lock().await.clone();
        if let Some(sender) = sender {
            let _ = sender.send(SignalingMessage::CameraState { state: state.to_string(), reason: reason.to_string(), code: code.to_string() }).await;
        }
    }
}

/// Asks the phone for a keyframe now instead of waiting for its next one. The request travels
/// upstream, so it enters at the source pad: sent to the branch's sink pad it is refused
/// ("sending custom-upstream event in wrong direction") and never reaches the phone.
fn ask_for_keyframe(pad: &gstreamer::Pad) {
    let request = gstreamer_video::UpstreamForceKeyUnitEvent::builder().all_headers(true).build();
    if !pad.send_event(request) { warn!("The phone camera could not be asked for a keyframe"); }
}

#[cfg(test)]
mod tests;
