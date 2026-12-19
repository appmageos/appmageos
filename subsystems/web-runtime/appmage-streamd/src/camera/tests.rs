//! A phone camera track reaches the machine's camera sink only after the person at
//! the machine allows it, and stops (lease released) when the phone stops. Before this change the
//! track went to the session's generic drain: these tests fail on that code (no frames reach
//! the camera sink, no consent is asked).
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Answer {
    allow: bool,
    asked: Arc<AtomicUsize>,
    leases_alive: Arc<AtomicUsize>,
}

struct LeaseGuard(Arc<AtomicUsize>);
impl Drop for LeaseGuard {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::SeqCst); }
}

#[async_trait::async_trait]
impl CameraConsent for Answer {
    async fn request(&self, request: ConsentRequest) -> Result<Lease, String> {
        assert_eq!(request.codec, "VP8");
        self.asked.fetch_add(1, Ordering::SeqCst);
        if !self.allow { return Err("Not allowed here".into()); }
        self.leases_alive.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(LeaseGuard(self.leases_alive.clone())))
    }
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

/// A phone: receives the desktop video (first m-line) and sends a VP8 camera (second).
fn connect_phone(webrtc: &gstreamer::Element) -> gstreamer::Pipeline {
    use std::str::FromStr;
    let offerer = gstreamer::ElementFactory::make("webrtcbin").property_from_str("bundle-policy", "max-bundle").build().unwrap();
    let phone = gstreamer::Pipeline::new();
    phone.add(&offerer).unwrap();
    let sink_bin = phone.clone();
    offerer.connect_pad_added(move |_, pad| {
        if pad.direction() != gstreamer::PadDirection::Src { return; }
        let sink = gstreamer::ElementFactory::make("fakesink").property("sync", false).build().unwrap();
        sink_bin.add(&sink).unwrap();
        sink.sync_state_with_parent().unwrap();
        let _ = pad.link(&sink.static_pad("sink").unwrap());
    });
    for (from, to) in [(webrtc.clone(), offerer.clone()), (offerer.clone(), webrtc.clone())] {
        let to = to.downgrade();
        from.connect("on-ice-candidate", false, move |args| {
            if let Some(to) = to.upgrade() {
                let mline = args[1].get::<u32>().unwrap();
                let candidate = args[2].get::<String>().unwrap();
                to.emit_by_name::<()>("add-ice-candidate", &[&mline, &candidate]);
            }
            None
        });
    }
    let caps = gstreamer::Caps::from_str("application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000,packetization-mode=(string)1,profile-level-id=(string)42e01f").unwrap();
    offerer.emit_by_name::<gstreamer_webrtc::WebRTCRTPTransceiver>("add-transceiver",
        &[&gstreamer_webrtc::WebRTCRTPTransceiverDirection::Recvonly, &caps]);
    let camera = gstreamer::parse::bin_from_description(
        "videotestsrc is-live=true pattern=ball ! video/x-raw,width=320,height=240,framerate=15/1 ! vp8enc deadline=1 keyframe-max-dist=15 \
         ! rtpvp8pay pt=96 ! capsfilter caps=application/x-rtp,media=video,encoding-name=VP8,payload=96,clock-rate=90000", true).unwrap();
    phone.add(&camera).unwrap();
    let template = offerer.pad_template("sink_%u").unwrap();
    let sink = offerer.request_pad(&template, None, None).unwrap();
    camera.static_pad("src").unwrap().link(&sink).unwrap();
    phone.set_state(gstreamer::State::Playing).unwrap();
    let offer = call(&offerer, "create-offer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("offer").unwrap();
    call(&offerer, "set-local-description", Some(&offer));
    call(webrtc, "set-remote-description", Some(&offer));
    let answer = call(webrtc, "create-answer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("answer").unwrap();
    call(webrtc, "set-local-description", Some(&answer));
    call(&offerer, "set-remote-description", Some(&answer));
    phone
}

struct Rig {
    pipeline: gstreamer::Pipeline,
    camera: Arc<CameraIngress>,
    frames: Arc<AtomicUsize>,
    asked: Arc<AtomicUsize>,
    leases: Arc<AtomicUsize>,
    states: mpsc::Receiver<SignalingMessage>,
    _phone: gstreamer::Pipeline,
    _runtime: tokio::runtime::Runtime,
}

fn rig(allow: bool) -> Option<Rig> {
    gstreamer::init().unwrap();
    for f in ["webrtcbin", "openh264enc", "vp8enc", "vp8dec", "rtpvp8depay"] {
        if gstreamer::ElementFactory::find(f).is_none() { eprintln!("{f} missing; skipped"); return None; }
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let pipeline = gstreamer::parse::launch(
        "webrtcbin name=webrtc bundle-policy=max-bundle \
         videotestsrc is-live=true ! video/x-raw,width=320,height=240 ! openh264enc ! h264parse \
         ! rtph264pay pt=102 config-interval=-1 \
         ! application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc.",
    ).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
    pipeline.set_state(gstreamer::State::Ready).unwrap();
    let frames = Arc::new(AtomicUsize::new(0));
    let counter = frames.clone();
    let sink: SinkFactory = Arc::new(move || {
        let sink = gstreamer::ElementFactory::make("fakesink").property("sync", false).property("async", false).build().map_err(|e| e.to_string())?;
        let counter = counter.clone();
        sink.static_pad("sink").unwrap().add_probe(gstreamer::PadProbeType::BUFFER, move |_, _| {
            counter.fetch_add(1, Ordering::SeqCst);
            gstreamer::PadProbeReturn::Ok
        });
        Ok(sink)
    });
    let asked = Arc::new(AtomicUsize::new(0));
    let leases = Arc::new(AtomicUsize::new(0));
    let (tx, states) = mpsc::channel(16);
    let signals = Arc::new(tokio::sync::Mutex::new(Some(tx)));
    let consent = Arc::new(Answer { allow, asked: asked.clone(), leases_alive: leases.clone() });
    let camera = CameraIngress::new("test".into(), &pipeline, consent, sink, signals, runtime.handle().clone());
    let webrtc = pipeline.by_name("webrtc").unwrap();
    camera.attach(&webrtc);
    let phone = connect_phone(&webrtc);
    pipeline.set_state(gstreamer::State::Playing).unwrap();
    Some(Rig { pipeline, camera, frames, asked, leases, states, _phone: phone, _runtime: runtime })
}

fn wait_for(mut check: impl FnMut() -> bool, ms: u64) -> bool {
    for _ in 0..(ms / 100) {
        if check() { return true; }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    check()
}

fn drain_states(rig: &mut Rig) -> Vec<String> {
    let mut out = vec![];
    while let Ok(SignalingMessage::CameraState { state, .. }) = rig.states.try_recv() { out.push(state); }
    out
}

#[test]
fn an_allowed_phone_camera_reaches_the_camera_sink_and_stops_cleanly() {
    let Some(mut rig) = rig(true) else { return };
    assert!(wait_for(|| rig.frames.load(Ordering::SeqCst) > 5, 10_000), "camera frames decoded into the camera sink");
    assert_eq!(rig.asked.load(Ordering::SeqCst), 1, "asked once");
    assert_eq!(rig.leases.load(Ordering::SeqCst), 1, "the indicator lease is held while live");
    assert!(rig.camera.is_live());
    let handle = rig._runtime.handle().clone();
    handle.block_on(rig.camera.stop());
    assert_eq!(rig.leases.load(Ordering::SeqCst), 0, "stop releases the lease (indicator off)");
    assert!(!rig.camera.is_live());
    assert_eq!(drain_states(&mut rig), vec!["asking", "live", "stopped"]);
    // Frames after a stop ask nothing until the phone starts again.
    std::thread::sleep(std::time::Duration::from_millis(800));
    assert_eq!(rig.asked.load(Ordering::SeqCst), 1, "no new question without camera-start");
    rig.camera.start();
    assert!(wait_for(|| rig.asked.load(Ordering::SeqCst) == 2, 5_000), "a restart asks again");
    rig.pipeline.set_state(gstreamer::State::Null).unwrap();
}

#[test]
fn a_refused_phone_camera_never_reaches_the_camera_sink() {
    let Some(mut rig) = rig(false) else { return };
    assert!(wait_for(|| rig.asked.load(Ordering::SeqCst) >= 1, 10_000), "the person is asked");
    std::thread::sleep(std::time::Duration::from_millis(1500));
    assert_eq!(rig.frames.load(Ordering::SeqCst), 0, "no frame reaches the machine's apps");
    assert_eq!(rig.asked.load(Ordering::SeqCst), 1, "a refusal is not asked again while frames keep coming");
    assert_eq!(rig.leases.load(Ordering::SeqCst), 0);
    assert!(!rig.camera.is_live());
    let states = drain_states(&mut rig);
    assert_eq!(&states[..2], &["asking".to_string(), "denied".to_string()]);
    rig.pipeline.set_state(gstreamer::State::Null).unwrap();
}

#[test]
fn answers_and_codecs() {
    assert!(parse_answer("{\"t\":\"allow\"}\n").is_ok());
    assert_eq!(parse_answer("{\"t\":\"deny\",\"reason\":\"No\"}").unwrap_err(), "No");
    assert!(parse_answer("").is_err());
    assert!(decoder_description("vp8").is_some());
    assert!(decoder_description("AV1").is_none());
    assert!(!ingress_supported("spice"));
}
