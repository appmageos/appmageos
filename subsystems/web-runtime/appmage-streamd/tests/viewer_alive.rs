//! A viewer counts as there while something comes from it, whatever the relay says about its browser.
#[path = "support/phone.rs"]
mod phone;

use std::time::Duration;

use appmage_streamd::session::viewer::VIEWER;
use gstreamer::prelude::*;

#[tokio::test(flavor = "multi_thread")]
async fn the_relays_word_does_not_end_a_viewer_that_still_answers() {
    gstreamer::init().unwrap();
    if ["webrtcbin", "nicesrc", "openh264enc", "vp8enc"].iter().any(|name| gstreamer::ElementFactory::find(name).is_none()) {
        assert!(std::env::var_os("APPMAGE_REQUIRE_PIPEWIRE").is_none(), "missing GStreamer elements");
        eprintln!("skipped, missing GStreamer elements");
        return;
    }
    let dir = std::env::temp_dir().join(format!("viewer-alive-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("XDG_RUNTIME_DIR", &dir);
    let session = phone::connect("alive", 320, 240, Duration::ZERO).await;
    let pause = || tokio::time::sleep(Duration::from_secs(8));
    for _ in 0..200 {
        if VIEWER.watched() { break; }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(VIEWER.watched(), "connected");
    session.phone.silence(true); // the camera is off: only the reports about the picture come
    session.transport.viewer_left().await;
    pause().await;
    VIEWER.watched();
    for round in 0..3 {
        pause().await;
        assert!(VIEWER.watched(), "round {round}: it still answers");
    }
    session.phone.pipeline.set_state(gstreamer::State::Null).unwrap();
    VIEWER.watched();
    pause().await;
    assert!(!VIEWER.watched(), "nothing comes any more");
    let _ = std::fs::remove_dir_all(&dir);
}
