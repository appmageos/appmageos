//! The phone camera as this machine's programs see it: a private PipeWire and WirePlumber, the real
//! camera node, and a reader built the way WebKitGTK 2.54 builds its capture pipeline
//! (GStreamerVideoCapturer.cpp): it takes the size from the device when it lists it and then
//! accepts only that size. Found on a test laptop on 2026-12-23: the camera was listed and opened,
//! but showed no picture and recordings were empty.
//!
//! Needs pipewire, wireplumber and GStreamer's PipeWire, VP8 and WebRTC plugins; skipped without
//! them, unless APPMAGE_REQUIRE_PIPEWIRE=1.
#[path = "support/phone.rs"]
mod phone;

use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gstreamer::prelude::*;

struct Daemons { children: Vec<Child>, dir: std::path::PathBuf }

impl Drop for Daemons {
    fn drop(&mut self) {
        for child in self.children.iter_mut().rev() { let _ = child.kill(); let _ = child.wait(); }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn wait_for(what: &str, limit: Duration, mut check: impl FnMut() -> bool) {
    let end = Instant::now() + limit;
    while !check() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A PipeWire session of our own, so the test never touches a real camera.
fn daemons() -> Option<Daemons> {
    let have = |program: &str| std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(program).is_file()));
    let missing: Vec<&str> = ["pipewire", "wireplumber"].into_iter().filter(|p| !have(p)).collect();
    let required = std::env::var_os("APPMAGE_REQUIRE_PIPEWIRE").is_some();
    if !missing.is_empty() {
        assert!(!required, "missing: {missing:?}");
        eprintln!("skipped, missing: {missing:?}");
        return None;
    }
    let dir = std::env::temp_dir().join(format!("phone-camera-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("XDG_RUNTIME_DIR", &dir);
    std::env::set_var("PIPEWIRE_RUNTIME_DIR", &dir);
    std::env::set_var("XDG_STATE_HOME", dir.join("state"));
    // The rule the image ships for programs that open a camera.
    let rules = dir.join("config/pipewire/client.conf.d");
    std::fs::create_dir_all(&rules).unwrap();
    std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../mkosi.extra/usr/share/pipewire/client.conf.d/60-appmage-camera-target.conf"), rules.join("60-appmage-camera-target.conf")).unwrap();
    std::env::set_var("XDG_CONFIG_HOME", dir.join("config"));
    gstreamer::init().unwrap();
    let lacking: Vec<&str> = ["pipewiresink", "pipewiresrc", "webrtcbin", "vp8enc", "vp8dec", "openh264enc", "nicesrc"].into_iter()
        .filter(|f| gstreamer::ElementFactory::find(f).is_none()).collect();
    if !lacking.is_empty() {
        assert!(!required, "missing GStreamer elements: {lacking:?}");
        eprintln!("skipped, missing GStreamer elements: {lacking:?}");
        return None;
    }
    let mut daemons = Daemons { children: vec![], dir: dir.clone() };
    let log = |name: &str| Stdio::from(std::fs::File::create(std::env::temp_dir().join(name)).unwrap());
    daemons.children.push(Command::new("pipewire").stdout(log("pipewire.log")).stderr(log("pipewire.err")).spawn().unwrap());
    wait_for("the PipeWire socket", Duration::from_secs(10), || dir.join("pipewire-0").exists());
    daemons.children.push(Command::new("wireplumber").stdout(log("wireplumber.log")).stderr(log("wireplumber.err")).spawn().unwrap());
    std::thread::sleep(Duration::from_secs(2));
    Some(daemons)
}

fn cameras() -> Vec<gstreamer::Device> {
    let monitor = gstreamer::DeviceMonitor::new();
    monitor.add_filter(Some("Video/Source"), None);
    monitor.start().unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let devices = monitor.devices().into_iter().collect();
    monitor.stop();
    devices
}

fn phone_camera(limit: Duration) -> gstreamer::Device {
    let mut found = None;
    wait_for("the phone camera in the camera list", limit, || {
        found = cameras().into_iter().find(|d| d.display_name().to_lowercase().contains("phone"));
        found.is_some()
    });
    found.unwrap()
}

struct Reader { pipeline: gstreamer::Pipeline, frames: Arc<AtomicUsize>, size: Arc<Mutex<(i32, i32)>>, listed: (i32, i32) }

impl Drop for Reader { fn drop(&mut self) { let _ = self.pipeline.set_state(gstreamer::State::Null); } }

/// WebKit's capture pipeline for one listed camera.
fn read_like_webkit(device: &gstreamer::Device) -> Reader {
    let caps = device.caps().expect("a listed camera has caps");
    let listed = caps.structure(0).and_then(|s| Some((s.get::<i32>("width").ok()?, s.get::<i32>("height").ok()?)))
        .unwrap_or_else(|| panic!("WebKit needs one fixed size, got {caps}"));
    let source = device.create_element(Some("camera")).unwrap();
    source.set_property("do-timestamp", true);
    source.set_property_from_str("use-bufferpool", "false");
    let pipeline = gstreamer::Pipeline::new();
    let rest = gstreamer::parse::bin_from_description(&format!(
        "capsfilter caps=video/x-raw,width={},height={} ! videoconvert ! videoscale ! videorate skip-to-first=true ! queue ! fakesink name=out sync=false", listed.0, listed.1), true).unwrap();
    pipeline.add_many([&source, rest.upcast_ref()]).unwrap();
    source.link(&rest).unwrap();
    let frames = Arc::new(AtomicUsize::new(0));
    let size = Arc::new(Mutex::new((0, 0)));
    let (count, seen) = (frames.clone(), size.clone());
    rest.by_name("out").unwrap().static_pad("sink").unwrap().add_probe(gstreamer::PadProbeType::BUFFER, move |pad, _| {
        count.fetch_add(1, Ordering::SeqCst);
        if let Some(caps) = pad.current_caps() {
            let s = caps.structure(0).unwrap();
            *seen.lock().unwrap() = (s.get("width").unwrap(), s.get("height").unwrap());
        }
        gstreamer::PadProbeReturn::Ok
    });
    pipeline.use_clock(Some(&gstreamer::SystemClock::obtain()));
    pipeline.set_state(gstreamer::State::Playing).unwrap();
    Reader { pipeline, frames, size, listed }
}

impl Reader {
    /// At least `n` more frames within the limit.
    fn expect_more(&self, n: usize, what: &str) {
        let from = self.frames.load(Ordering::SeqCst);
        let end = Instant::now() + Duration::from_secs(8);
        while self.frames.load(Ordering::SeqCst) < from + n {
            if Instant::now() > end {
                let error = self.pipeline.bus().unwrap().pop_filtered(&[gstreamer::MessageType::Error]).map(|m| format!("{m:?}"));
                panic!("{what}: {} frames after {from}; reader error: {error:?}", self.frames.load(Ordering::SeqCst) - from);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Frames a program gets within three seconds when it asks for the camera named `target`.
fn frames_from(target: &str) -> usize {
    let pipeline = gstreamer::parse::launch(&format!("pipewiresrc target-object={target} ! video/x-raw ! fakesink name=out sync=false")).unwrap()
        .downcast::<gstreamer::Pipeline>().unwrap();
    let frames = Arc::new(AtomicUsize::new(0));
    let count = frames.clone();
    pipeline.by_name("out").unwrap().static_pad("sink").unwrap().add_probe(gstreamer::PadProbeType::BUFFER, move |_, _| {
        count.fetch_add(1, Ordering::SeqCst);
        gstreamer::PadProbeReturn::Ok
    });
    let _ = pipeline.set_state(gstreamer::State::Playing);
    std::thread::sleep(Duration::from_secs(3));
    // pipewiresrc waits 30 s for a camera that is not there before it closes; nothing here depends on it.
    std::thread::spawn(move || pipeline.set_state(gstreamer::State::Null));
    frames.load(Ordering::SeqCst)
}

/// One daemon pair for the whole file, so the checks run in order in one test.
#[test]
fn the_phone_camera_gives_a_steady_picture_to_a_browser() {
    let Some(_daemons) = daemons() else { return };
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let session = runtime.block_on(phone::connect("ccee170c-test", 270, 480, Duration::from_secs(3)));
    let phone = &session.phone;

    let device = phone_camera(Duration::from_secs(20));
    let reader = read_like_webkit(&device);
    reader.expect_more(20, "the first picture");

    phone.resize(720, 1280);
    std::thread::sleep(Duration::from_millis(500));
    reader.expect_more(40, "the picture after the phone raised its frame size");
    phone.resize(1280, 720);
    std::thread::sleep(Duration::from_millis(500));
    reader.expect_more(40, "the picture after the phone was turned");
    assert_eq!(*reader.size.lock().unwrap(), reader.listed, "the size a program saw when it listed the camera never changes");
    drop(reader);

    // A second program opening the camera later.
    let again = read_like_webkit(&phone_camera(Duration::from_secs(5)));
    again.expect_more(20, "the picture when the camera is opened again");
    drop(again);

    runtime.block_on(async { let _ = session.transport.stop_camera(); });
    wait_for("the camera to leave the camera list", Duration::from_secs(8), || !cameras().iter().any(|d| d.display_name().to_lowercase().contains("phone")));
    assert_eq!(*session.told.lock().unwrap(), ["asking", "live", "stopped"]);

    // A program that still asks for the phone gets nothing, not the computer's own camera.
    let own = gstreamer::parse::launch("videotestsrc is-live=true ! video/x-raw,format=YUY2,width=640,height=360,framerate=30/1 \
        ! pipewiresink mode=provide sync=false stream-properties=\"p,media.class=Video/Source,media.role=Camera,node.name=own-camera,node.description=Own\"").unwrap();
    own.set_state(gstreamer::State::Playing).unwrap();
    wait_for("the computer's own camera", Duration::from_secs(10), || cameras().iter().any(|d| d.display_name() == "Own"));
    assert_eq!(frames_from("appmage-phone-camera-ccee170ctest"), 0, "another camera answered for the phone");
    assert!(frames_from("own-camera") > 5, "a camera that is there still opens");
    own.set_state(gstreamer::State::Null).unwrap();

    phone.pipeline.set_state(gstreamer::State::Null).unwrap();
    runtime.block_on(async { tokio::time::timeout(Duration::from_secs(10), session.transport.teardown()).await }).expect("the session closes");

    // A phone that sends the camera's own size all the time (MageLink 0.1.2), while programs open and
    // close the camera. Decoding into PipeWire's own buffers ended the whole process here.
    let session = runtime.block_on(phone::connect("ccee170d-test", 1280, 720, Duration::from_millis(200)));
    for round in 1..=8 {
        let reader = read_like_webkit(&phone_camera(Duration::from_secs(20)));
        assert_eq!(reader.listed, (1280, 720));
        reader.expect_more(15, &format!("the full-size picture, opened {round} times"));
    }
    session.phone.pipeline.set_state(gstreamer::State::Null).unwrap();
    runtime.block_on(async { tokio::time::timeout(Duration::from_secs(10), session.transport.teardown()).await }).expect("the full-size session closes");
}
