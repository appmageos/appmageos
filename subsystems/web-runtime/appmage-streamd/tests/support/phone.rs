//! A MageLink phone and the machine it is connected to. The machine is the real [`WebRtcTransport`]
//! with a stand-in screen and a person who allows the camera on the real consent socket. The phone
//! sends a VP8 camera whose frame size can change while it runs, as libwebrtc's does. Its keyframes
//! are as rare as libwebrtc's: only at the start, on a size change, and when the receiver asks.
#![allow(dead_code)]
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use appmage_streamd::control::protocol::DisplayTarget;
use appmage_streamd::input::protocol::InputMessage;
use appmage_streamd::runtime::GlibBridge;
use appmage_streamd::session::capabilities::SourceCapabilities;
use appmage_streamd::source::{SourceError, StreamSource};
use appmage_streamd::webrtc::{SignalingMessage, WebRtcTransport};
use gstreamer::prelude::*;

/// A screen that is always there.
struct Screen;

#[async_trait::async_trait]
impl StreamSource for Screen {
    fn id(&self) -> &str { "test" }
    fn source_type(&self) -> &str { "shadow" }
    fn capabilities(&self) -> SourceCapabilities { SourceCapabilities::default() }
    async fn start(&mut self, _bridge: &GlibBridge) -> Result<(), SourceError> { Ok(()) }
    async fn stop(&mut self) -> Result<(), SourceError> { Ok(()) }
    async fn apply_display_target(&mut self, _target: &DisplayTarget) -> Result<(), SourceError> { Ok(()) }
    async fn handle_input(&mut self, _event: &InputMessage) -> Result<(), SourceError> { Ok(()) }
    fn build_pipeline_desc(&mut self, _session_id: &str, _target: &DisplayTarget) -> Result<String, SourceError> {
        Ok("webrtcbin name=webrtc bundle-policy=max-bundle \
            videotestsrc is-live=true ! video/x-raw,width=320,height=240,framerate=10/1 ! openh264enc name=videoenc ! h264parse \
            ! rtph264pay name=videopay pt=102 config-interval=-1 \
            ! application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc.".into())
    }
}

/// Answers Allow on the consent socket after `delay`, as the person's session does. The camera's
/// lease is the open connection.
async fn allow_the_camera(delay: Duration) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let dir = std::path::PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").unwrap()).join("appmage-remote-camera");
    std::fs::create_dir_all(&dir).unwrap();
    let _ = std::fs::remove_file(dir.join("camera.sock"));
    let listener = tokio::net::UnixListener::bind(dir.join("camera.sock")).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let _ = stream.read_line(&mut String::new()).await;
                tokio::time::sleep(delay).await;
                let _ = stream.write_all(b"{\"t\":\"allow\"}\n").await;
                let _ = stream.read(&mut [0u8; 1]).await;
            });
        }
    });
}

fn call(element: &gstreamer::Element, signal: &str, arg: Option<&gstreamer_webrtc::WebRTCSessionDescription>) -> Option<gstreamer::Structure> {
    let promise = gstreamer::Promise::new();
    match arg {
        Some(desc) => element.emit_by_name::<()>(signal, &[desc, &promise]),
        None => element.emit_by_name::<()>(signal, &[&None::<gstreamer::Structure>, &promise]),
    }
    promise.wait();
    promise.get_reply().map(|r| r.to_owned())
}

pub struct Phone {
    pub pipeline: gstreamer::Pipeline,
}

impl Phone {
    /// The phone was turned, or its encoder changed the size it sends.
    pub fn resize(&self, width: i32, height: i32) {
        self.pipeline.by_name("size").unwrap().set_property("caps", size_caps(width, height));
    }

    /// The phone's camera goes silent (true) or sends again (false).
    pub fn silence(&self, silent: bool) {
        self.pipeline.by_name("mute").unwrap().set_property("drop", silent);
    }
}

fn size_caps(width: i32, height: i32) -> gstreamer::Caps {
    gstreamer::Caps::builder("video/x-raw").field("format", "I420").field("width", width).field("height", height)
        .field("framerate", gstreamer::Fraction::new(30, 1)).build()
}

/// A phone connected to a machine, its camera on at `width`x`height`.
pub struct Session {
    pub phone: Phone,
    pub transport: Arc<WebRtcTransport>,
    /// What the phone was told about its camera.
    pub told: Arc<Mutex<Vec<String>>>,
}

pub async fn connect(session_id: &str, width: i32, height: i32, answer_after: Duration) -> Session {
    allow_the_camera(answer_after).await;
    let (bridge, _loop) = GlibBridge::new();
    let source: Arc<tokio::sync::Mutex<Box<dyn StreamSource>>> = Arc::new(tokio::sync::Mutex::new(Box::new(Screen)));
    let transport = Arc::new(WebRtcTransport::new(session_id.into(), source, SourceCapabilities::default(), vec![], bridge, None));
    let (tx, mut signals) = tokio::sync::mpsc::channel(256);
    transport.set_signaling_sender(tx).await;
    transport.initialize_pipeline().await.unwrap();

    let (phone, offer, mut candidates) = tokio::task::spawn_blocking(move || dial(width, height)).await.unwrap();
    let told = Arc::new(Mutex::new(vec![]));
    let (offerer, heard) = (phone.pipeline.by_name("phone").unwrap(), told.clone());
    let (answered, answer) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut answered = Some(answered);
        while let Some(signal) = signals.recv().await {
            match signal {
                SignalingMessage::Answer { sdp } => {
                    let sdp = gstreamer_sdp::SDPMessage::parse_buffer(sdp.as_bytes()).unwrap();
                    let answer = gstreamer_webrtc::WebRTCSessionDescription::new(gstreamer_webrtc::WebRTCSDPType::Answer, sdp);
                    let offerer = offerer.clone();
                    tokio::task::spawn_blocking(move || call(&offerer, "set-remote-description", Some(&answer))).await.unwrap();
                    if let Some(answered) = answered.take() { let _ = answered.send(()); }
                }
                SignalingMessage::IceCandidate { candidate } => {
                    offerer.emit_by_name::<()>("add-ice-candidate", &[&candidate.sdp_m_line_index.unwrap_or(0), &candidate.candidate]);
                }
                SignalingMessage::CameraState { state, .. } => heard.lock().unwrap().push(state),
                _ => {}
            }
        }
    });
    transport.handle_sdp_offer(offer).await.unwrap();
    answer.await.unwrap();
    let machine = transport.clone();
    tokio::spawn(async move {
        while let Some((mline, candidate)) = candidates.recv().await {
            let _ = machine.add_remote_ice_candidate(candidate, Some(mline), None).await;
        }
    });
    Session { phone, transport, told }
}

type Candidates = tokio::sync::mpsc::UnboundedReceiver<(u32, String)>;

/// The phone's side up to its offer: it receives the screen (first m-line) and sends its camera (second).
fn dial(width: i32, height: i32) -> (Phone, String, Candidates) {
    let offerer = gstreamer::ElementFactory::make("webrtcbin").name("phone").property_from_str("bundle-policy", "max-bundle").build().unwrap();
    let pipeline = gstreamer::Pipeline::new();
    pipeline.add(&offerer).unwrap();
    // The phone's own pipeline must know its latency too, or its RTP session sends no RTCP.
    let latency_of = pipeline.downgrade();
    pipeline.bus().unwrap().set_sync_handler(move |_, message| {
        if let (gstreamer::MessageView::Latency(_), Some(pipeline)) = (message.view(), latency_of.upgrade()) {
            pipeline.call_async(|pipeline| { let _ = pipeline.recalculate_latency(); });
        }
        gstreamer::BusSyncReply::Drop
    });
    let sink_bin = pipeline.downgrade();
    offerer.connect_pad_added(move |_, pad| {
        let Some(sink_bin) = sink_bin.upgrade().filter(|_| pad.direction() == gstreamer::PadDirection::Src) else { return };
        let sink = gstreamer::ElementFactory::make("fakesink").property("sync", false).property("async", false).build().unwrap();
        sink_bin.add(&sink).unwrap();
        sink.sync_state_with_parent().unwrap();
        let _ = pad.link(&sink.static_pad("sink").unwrap());
    });
    let (found, candidates) = tokio::sync::mpsc::unbounded_channel();
    offerer.connect("on-ice-candidate", false, move |args| {
        let _ = found.send((args[1].get::<u32>().unwrap(), args[2].get::<String>().unwrap()));
        None
    });
    let caps = gstreamer::Caps::from_str("application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000,packetization-mode=(string)1,profile-level-id=(string)42e01f").unwrap();
    offerer.emit_by_name::<gstreamer_webrtc::WebRTCRTPTransceiver>("add-transceiver",
        &[&gstreamer_webrtc::WebRTCRTPTransceiverDirection::Recvonly, &caps]);
    let camera = gstreamer::parse::bin_from_description(
        "videotestsrc is-live=true pattern=ball ! capsfilter name=size ! valve name=mute \
         ! vp8enc deadline=1 cpu-used=8 keyframe-max-dist=9000 target-bitrate=800000 \
         ! rtpvp8pay pt=96 picture-id-mode=15-bit ! capsfilter caps=application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000,rtcp-fb-nack-pli=(boolean)true,rtcp-fb-ccm-fir=(boolean)true", true).unwrap();
    camera.by_name("size").unwrap().set_property("caps", size_caps(width, height));
    pipeline.add(&camera).unwrap();
    let template = offerer.pad_template("sink_%u").unwrap();
    let sink = offerer.request_pad(&template, None, None).unwrap();
    camera.static_pad("src").unwrap().link(&sink).unwrap();
    pipeline.set_state(gstreamer::State::Playing).unwrap();
    let offer = call(&offerer, "create-offer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("offer").unwrap();
    call(&offerer, "set-local-description", Some(&offer));
    (Phone { pipeline }, offer.sdp().as_text().unwrap(), candidates)
}
