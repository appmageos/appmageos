//! The screen captures of a remote desktop: one monitor, or all of them composed into one picture.

use std::os::unix::io::RawFd;

use gstreamer::prelude::*;
use tracing::{info, warn};

use crate::source::monitors::{self, Monitor, View};
use crate::source::portal::{self, PortalScreenCast};

const FPS: u32 = 30;

/// One monitor's stream from the portal. Dropping it ends the capture: only after its element stopped.
struct Capture {
    /// Unknown when the compositor did not list its monitors.
    monitor: Option<Monitor>,
    session: String,
    fd: RawFd,
    node: u32,
    /// The portal ends the session when its caller leaves the bus.
    _bus: gio::DBusConnection,
}

impl Capture {
    fn open(monitor: Option<Monitor>) -> Result<Self, String> {
        let (types, cursor) = capture_request();
        if let Some(monitor) = &monitor {
            if let Err(error) = portal::queue_capture_target(&serde_json::json!({ "type": "output", "name": monitor.name })) {
                warn!(monitor = %monitor.name, error = %error, "Could not ask for the monitor by name");
            }
        }
        let stream = PortalScreenCast::create_stream_with(types, cursor)?;
        info!(monitor = ?monitor.as_ref().map(|m| &m.name), node = stream.pipewire_node, "Capturing a monitor");
        Ok(Self { monitor, session: stream.session_handle, fd: stream.pipewire_fd, node: stream.pipewire_node, _bus: stream.dbus_conn })
    }

    fn source(&self) -> String {
        format!("appmagepipewiresrc fd={} node-id={} do-timestamp=true", self.fd, self.node)
    }

    fn upright(&self) -> &'static str {
        monitors::upright_filter(self.monitor.as_ref().map_or("normal", |monitor| monitor.transform.as_str()))
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = PortalScreenCast::close_session(&self.session);
        let _ = nix::unistd::close(self.fd);
    }
}

/// What a remote desktop asks the ScreenCast portal for: whole monitors, and the cursor painted
/// into the frames. In hidden mode a machine with a hardware cursor plane showed no cursor at all
/// (seen on a test laptop, 2026-12-15). Embedded mode makes wlroots lock software cursors for the
/// capture (`ext_image_capture_source_v1/output.c`
/// `wlr_output_lock_software_cursors`), so the remote viewer sees the real pointer and its
/// shape (resize, text, busy) whatever cursor mode the machine runs.
fn capture_request() -> (u32, u32) {
    (portal::SOURCE_MONITOR, portal::CURSOR_EMBEDDED)
}

/// Why a view cannot be shown. The viewer has the text for each code.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CaptureError {
    #[error("the monitor is not connected")]
    NotConnected,
    #[error("{0}")]
    Failed(String),
}

impl CaptureError {
    pub fn code(&self) -> &'static str {
        match self {
            CaptureError::NotConnected => "monitor-not-connected",
            CaptureError::Failed(_) => "monitor-not-shown",
        }
    }
}

pub struct Captures {
    view: View,
    list: Vec<Capture>,
}

impl Default for Captures {
    fn default() -> Self {
        Self { view: View::Main, list: Vec::new() }
    }
}

impl Captures {
    /// Asks the portal for every monitor of `view`. The answers may take seconds.
    pub async fn open(view: View) -> Result<Self, CaptureError> {
        tokio::task::spawn_blocking(move || {
            let connected = monitors::connected();
            let wanted = match &view {
                View::Main => vec![monitors::main_monitor(&connected, monitors::chosen_main().as_deref()).cloned()],
                View::Named(name) => vec![Some(connected.into_iter().find(|m| m.name == *name).ok_or(CaptureError::NotConnected)?)],
                View::All if connected.is_empty() => return Err(CaptureError::NotConnected),
                View::All => connected.into_iter().map(Some).collect(),
            };
            let list = wanted.into_iter().map(Capture::open).collect::<Result<_, _>>().map_err(CaptureError::Failed)?;
            Ok(Self { view, list })
        }).await.map_err(|e| CaptureError::Failed(e.to_string()))?
    }

    pub fn view(&self) -> &View {
        &self.view
    }

    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }

    /// The one monitor shown; None when all are, or when it is not known.
    pub fn monitor(&self) -> Option<&Monitor> {
        match self.view {
            View::All => None,
            _ => self.list.first()?.monitor.as_ref(),
        }
    }

    fn monitors(&self) -> Vec<Monitor> {
        self.list.iter().filter_map(|capture| capture.monitor.clone()).collect()
    }

    /// The size of the picture of all monitors.
    pub fn picture_size(&self) -> Option<(i32, i32)> {
        Some(monitors::together(&self.monitors()).0).filter(|(width, height)| *width > 0 && *height > 0)
    }

    /// The video element of the pipeline, by the name every other part knows it by.
    pub fn element(&self) -> Result<gstreamer::Element, String> {
        let first = self.list.first().ok_or("nothing is captured")?;
        let element = if self.view == View::All {
            let sources: Vec<_> = self.list.iter().map(|capture| (capture.source(), capture.upright())).collect();
            bin(&compose(&sources, &self.monitors()))?
        } else if first.upright().is_empty() {
            gstreamer::ElementFactory::make("appmagepipewiresrc")
                .property("fd", first.fd).property("node-id", first.node).property("do-timestamp", true)
                .build().map_err(|e| e.to_string())?
        } else {
            // Not more pictures than are sent: turning them costs time.
            bin(&format!("{} ! {} {}", first.source(), limited(), first.upright()))?
        };
        element.set_property("name", "videosrc");
        Ok(element)
    }
}

fn limited() -> String {
    format!("queue max-size-buffers=2 leaky=downstream ! videorate drop-only=true ! video/x-raw,framerate={FPS}/1")
}

fn bin(description: &str) -> Result<gstreamer::Element, String> {
    Ok(gstreamer::parse::bin_from_description(description, true).map_err(|e| e.to_string())?.upcast())
}

/// One picture of several sources, each at its monitor's place. A monitor on which nothing moves keeps its last picture.
fn compose(sources: &[(String, &str)], monitors: &[Monitor]) -> String {
    let ((width, height), places) = monitors::together(monitors);
    let pads: String = places.iter().enumerate()
        .map(|(i, (x, y, w, h))| format!(" sink_{i}::xpos={x} sink_{i}::ypos={y} sink_{i}::width={w} sink_{i}::height={h}")).collect();
    let branches: String = sources.iter().enumerate()
        .map(|(i, (source, upright))| format!(" {source} ! {} {upright} ! all.sink_{i}", limited())).collect();
    format!("compositor name=all background=black ignore-inactive-pads=true start-time-selection=first{pads} \
             ! capsfilter caps=video/x-raw,width={width},height={height},framerate={FPS}/1,pixel-aspect-ratio=1/1{branches}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_desktop_paints_the_cursor_into_its_frames() {
        assert_eq!(capture_request(), (portal::SOURCE_MONITOR, portal::CURSOR_EMBEDDED));
    }

    /// Two still monitors, one turned: each is at its place, and the space between them is black.
    #[test]
    fn all_monitors_are_composed_by_their_places() {
        gstreamer::init().unwrap();
        let monitor = |name: &str, x, y, transform: &str| Monitor {
            name: name.into(), x, y, width: 640, height: 360, transform: transform.into(), scale: 1.0, label: String::new(),
        };
        let desk = [monitor("A", 0, 0, "normal"), monitor("B", 640, 0, "90")];
        let still = |colour: &str| format!("videotestsrc is-live=true pattern=solid-color foreground-color={colour} ! video/x-raw,format=BGRx,width=640,height=360,framerate=30/1");
        let sources = [(still("0xffff0000"), ""), (still("0xff0000ff"), monitors::upright_filter("90"))];
        let pipeline = gstreamer::Pipeline::new();
        let all = bin(&compose(&sources, &desk)).unwrap();
        let sink = bin("videoconvert ! video/x-raw,format=RGB ! appsink name=out sync=false max-buffers=1 drop=true").unwrap();
        pipeline.add_many([&all, &sink]).unwrap();
        all.link(&sink).unwrap();
        pipeline.set_state(gstreamer::State::Playing).unwrap();
        let out = pipeline.by_name("out").unwrap().downcast::<gstreamer_app::AppSink>().unwrap();
        let sample = (0..20).map(|_| out.pull_sample().unwrap()).last().unwrap();
        pipeline.set_state(gstreamer::State::Null).unwrap();
        let caps = sample.caps().unwrap().structure(0).unwrap();
        assert_eq!((caps.get::<i32>("width").unwrap(), caps.get::<i32>("height").unwrap()), (1000, 640));
        let map = sample.buffer().unwrap().map_readable().unwrap();
        let at = |x: usize, y: usize| { let i = y * 3000 + x * 3; [map[i] > 200, map[i + 1] > 50, map[i + 2] > 200] };
        assert_eq!(at(20, 20), [true, false, false]);
        assert_eq!(at(980, 620), [false, false, true]);
        assert_eq!(at(20, 620), [false, false, false]);
    }
}
