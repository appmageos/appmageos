//! Recording mode: `appmage-streamd --record-out FILE …`.
//!
//! One process records one video source (or none) plus any number of audio tracks
//! into a robust MP4 (header refreshed every second) that stays playable even if the process dies. The Screenshot
//! recorder and Studio capture both use it; Studio runs one per source (screen, each
//! window, each camera) so every track is kept separately.
//!
//! Video sources:
//!   screen | screen:<output>         a monitor, through the screen-share portal
//!   window:<identifier>              one window (appmage-capture list-windows)
//!   camera:/dev/videoN               a V4L2 camera (webcam, capture card)
//!   camera:pw:<node name or serial>  a PipeWire camera node
//!   none                             audio only
//! Audio tracks (repeatable): desktop | mic | mic:<pulse/pipewire source name>
//!
//! Status goes to stdout as one JSON object per line:
//!   {"event":"started", "baseTimeMonotonicNs", "firstFrameMonotonicNs", "encoder", "source", …}
//!   {"event":"stopped", "frames", "seconds"} | {"event":"error", "message"}
//!   {"event":"level", "track", "peak"}  how loud audio track N is, ten times a second while it gets sound (dB)
//!   {"event":"screen", "on"}  the recorded screen went off or came back (screen_on.rs)
//! File timestamps are running time on the system monotonic clock: a frame at PTS t
//! was captured at baseTimeMonotonicNs + t, the same clock as the compositor event log.
//! Stop with SIGINT/SIGTERM (finishes the file) or --record-max-seconds.

use crate::source::encoder::{is_element_available, is_hardware_encoder_functional};
use crate::source::portal::{self, PortalScreenCast, PortalStream};
use gstreamer as gst;
use gstreamer::prelude::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct RecordOptions {
    pub out: PathBuf,
    pub video: String,
    pub audio: Vec<String>,
    pub cursor: String,
    pub fps: u32,
    pub bitrate_kbps: u32,
    /// Logical region of the captured output: x, y, width, height.
    pub crop: Option<[f64; 4]>,
    /// Logical size of the captured output, to scale `crop` to stream pixels.
    pub crop_reference: Option<[f64; 2]>,
    pub source: String,
    pub encoder: String,
    pub max_seconds: Option<f64>,
}

pub(crate) fn emit(value: serde_json::Value) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", value);
    let _ = out.flush();
}

fn monotonic_ns() -> u64 {
    let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64
}

#[cfg(test)]
pub fn parse_numbers<const N: usize>(text: &str) -> Result<[f64; N], String> {
    let parts: Vec<f64> = text
        .split(',')
        .map(|p| p.trim().parse::<f64>().map_err(|_| format!("'{}' is not a number list", text)))
        .collect::<Result<_, _>>()?;
    parts.try_into().map_err(|_| format!("'{}' needs {} numbers", text, N))
}

enum VideoSource {
    None,
    Portal { types: u32, target: Option<serde_json::Value> },
    V4l2(String),
    PipeWireCamera(String),
}

fn parse_video(spec: &str) -> Result<VideoSource, String> {
    Ok(match spec {
        "none" => VideoSource::None,
        "screen" => VideoSource::Portal { types: portal::SOURCE_MONITOR, target: None },
        s if s.starts_with("screen:") => VideoSource::Portal {
            types: portal::SOURCE_MONITOR,
            target: Some(json!({"type": "output", "name": &s[7..]})),
        },
        s if s.starts_with("window:") && s.len() > 7 => VideoSource::Portal {
            types: portal::SOURCE_WINDOW,
            target: Some(json!({"type": "window", "identifier": &s[7..]})),
        },
        s if s.starts_with("camera:/dev/") => VideoSource::V4l2(s[7..].to_string()),
        s if s.starts_with("camera:pw:") && s.len() > 10 => VideoSource::PipeWireCamera(s[10..].to_string()),
        other => return Err(format!("unknown video source '{}'", other)),
    })
}

fn cursor_mode(text: &str) -> Result<u32, String> {
    match text {
        "hidden" => Ok(portal::CURSOR_HIDDEN),
        "embedded" => Ok(portal::CURSOR_EMBEDDED),
        "metadata" => Ok(portal::CURSOR_METADATA),
        other => Err(format!("unknown cursor mode '{}' (hidden, embedded, metadata)", other)),
    }
}

/// Encode chains in preference order. BT.709 limited range is converted explicitly
/// (a full-range tag on limited-range pixels shifts every color).
fn encode_chains(opts: &RecordOptions) -> Vec<(&'static str, String)> {
    let kbps = if opts.bitrate_kbps > 0 { opts.bitrate_kbps } else { 24_000 };
    let gop = (opts.fps * 2).max(30);
    let threads = encode_threads();
    let mut chains = Vec::new();
    let want_hw = opts.encoder != "software";
    let want_sw = opts.encoder != "hardware";
    if want_hw && is_hardware_encoder_functional("vah264enc") && is_element_available("vapostproc") {
        chains.push(("vah264enc", format!(
            "vapostproc ! video/x-raw(memory:VAMemory),format=NV12,colorimetry=bt709 \
             ! vah264enc name=enc rate-control=vbr bitrate={kbps} key-int-max={gop} \
             ! video/x-h264,profile=high ! h264parse config-interval=-1")));
    }
    if want_sw && is_element_available("x264enc") {
        chains.push(("x264enc", format!(
            "videoconvert n-threads={threads} ! video/x-raw,format=I420,colorimetry=bt709 \
             ! x264enc name=enc speed-preset=veryfast bitrate={kbps} key-int-max={gop} \
             ! video/x-h264,profile=high ! h264parse config-interval=-1")));
    }
    if want_sw && is_element_available("openh264enc") {
        // One slice per thread: openh264 encodes slices in parallel; one slice (its default) is one core, which a
        // 1080p desktop at 30 fps outruns (measured on a test VM: 16 -> 28 fps on worst-case content).
        chains.push(("openh264enc", format!(
            "videoconvert n-threads={threads} ! video/x-raw,format=I420,colorimetry=bt709 \
             ! openh264enc name=enc bitrate={bps} complexity=low gop-size={gop} multi-thread={threads} slice-mode=n-slices num-slices={threads} \
             ! h264parse config-interval=-1", bps = kbps as u64 * 1000)));
    }
    chains
}

/// The name sources know the recorder by. The microphone sign in the panel names it and must not take it for the
/// remote desktop's own stream ("appmage-streamd"), which it does not show.
const RECORDER_CLIENT_NAME: &str = "AppMageOS recorder";
/// The same for measuring, which records nothing.
const SOUND_CHECK_CLIENT_NAME: &str = "AppMageOS sound check";

/// Measures what passes and changes nothing. In front of audiorate: that one fills a silent hour with silence in one
/// go when sound comes back, and each tenth of a second of it would be a message.
fn level_meter(index: usize) -> String {
    if is_element_available("level") {
        format!(" ! level name=alevel{index} interval=100000000 post-messages=true")
    } else {
        String::new()
    }
}

/// `{"event":"level","track":N,"peak":dB}` from a level element's message: the louder channel, one decimal, null for
/// digital silence, which GStreamer reports as about -350 dB (24 bits end at -144).
pub(crate) fn level_event(msg: &gst::Message) -> Option<serde_json::Value> {
    let gst::MessageView::Element(element) = msg.view() else { return None };
    let structure = element.structure().filter(|s| s.name() == "level")?;
    let track: usize = msg.src()?.name().strip_prefix("alevel")?.parse().ok()?;
    let peaks = structure.get::<gst::glib::ValueArray>("peak").ok()?;
    let peak = peaks.iter().filter_map(|v| v.get::<f64>().ok()).fold(f64::NEG_INFINITY, f64::max);
    let peak = (peak > -300.0).then(|| (peak * 10.0).round() / 10.0);
    Some(json!({"event": "level", "track": track, "peak": peak}))
}

/// The same source and meter as a recording's track, with nothing behind them (measure.rs).
pub(crate) fn measuring_chain(spec: &str, index: usize) -> Result<String, String> {
    let device = audio_device(spec)?;
    let meter = level_meter(index);
    if meter.is_empty() {
        return Err("the sound meter is not installed (GStreamer level)".into());
    }
    Ok(format!("{} ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2{meter} ! fakesink sync=false",
        audio_source(spec, &device, is_element_available("pipewiresrc")).replace(RECORDER_CLIENT_NAME, SOUND_CHECK_CLIENT_NAME)))
}

fn audio_device(spec: &str) -> Result<String, String> {
    let device = match spec {
        "desktop" => "@DEFAULT_MONITOR@".to_string(),
        "mic" => "@DEFAULT_SOURCE@".to_string(),
        s if s.starts_with("mic:") && s.len() > 4 => s[4..].to_string(),
        other => return Err(format!("unknown audio source '{}' (desktop, mic, mic:<name>)", other)),
    };
    if device.contains(|c: char| c == '"' || c == '!' || c.is_whitespace()) {
        return Err(format!("invalid audio device name '{}'", device));
    }
    Ok(device)
}

fn audio_chain(spec: &str, index: usize) -> Result<String, String> {
    let device = audio_device(spec)?;
    let meter = level_meter(index);
    let encoder = if is_element_available("opusenc") {
        "opusenc bitrate=160000"
    } else {
        "avenc_aac bitrate=192000"
    };
    Ok(format!(
        // audiorate: a monitor sends nothing while the desktop is silent; filling those holes with silence keeps
        // later sound in sync with the picture in every player and editor.
        "{} name=asrc{index} ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2{meter} ! audiorate \
         ! {encoder} name=aenc{index} ! queue ! mux.",
        audio_source(spec, &device, is_element_available("pipewiresrc"))))
}

/// How much audio a source (`mic`, `mic:<name>`) may hold while the recorder is not reading: 2 s.
pub const SOURCE_BUFFER_US: u64 = 2_000_000;

/// After a stop, how long the audio tracks may take to reach the stop time: the source buffer plus 1 s. A source
/// that has not got there by then (stalled, or sending nothing) is ended where it is.
pub const AUDIO_DRAIN_LIMIT: Duration = Duration::from_micros(SOURCE_BUFFER_US + 1_000_000);

/// How long an audio track past the stop waits for the video's end to be known.
const VIDEO_END_WAIT: Duration = Duration::from_millis(1000);

/// Ends each audio track where the video ends (at the stop, or at its last picture if that ends later), not at the
/// stop request.
///
/// A source reads up to `SOURCE_BUFFER_US` behind real time (the pulse server holds what the recorder has not taken
/// yet). An end-of-stream sent to it at the stop is pushed before that backlog, so the backlog was lost: takes ended
/// their audio 0.05-0.47 s before their video (default VM, 2026-12-11: ch-apps 22.96 s of audio, 23.43 s of video).
/// At a stop the video sources end at once; each audio track keeps reading until a buffer at or past where the
/// video ended (the end of its last picture, known once its end-of-stream reaches the encoder) would reach its
/// encoder, and ends before it.
struct AudioDrain {
    stop_at: Arc<AtomicU64>,
    /// End of the last picture into the video encoder (ns), and whether the video has ended (true without video).
    video_end: Arc<AtomicU64>,
    video_done: Arc<AtomicBool>,
    tracks: Vec<(gst::Element, Arc<AtomicBool>)>,
}

impl AudioDrain {
    fn install(pipeline: &gst::Pipeline) -> Self {
        let stop_at = Arc::new(AtomicU64::new(u64::MAX));
        let video_end = Arc::new(AtomicU64::new(0));
        let video_done = Arc::new(AtomicBool::new(true));
        if let Some(pad) = pipeline.by_name("enc").and_then(|e| e.static_pad("sink")) {
            video_done.store(false, Ordering::Relaxed);
            let (end, done) = (video_end.clone(), video_done.clone());
            pad.add_probe(gst::PadProbeType::BUFFER | gst::PadProbeType::EVENT_DOWNSTREAM, move |_, info| {
                match &info.data {
                    Some(gst::PadProbeData::Buffer(b)) => if let Some(pts) = b.pts() {
                        end.fetch_max(pts.nseconds() + b.duration().map(|d| d.nseconds()).unwrap_or(0), Ordering::Relaxed);
                    },
                    Some(gst::PadProbeData::Event(e)) if e.type_() == gst::EventType::Eos => done.store(true, Ordering::Relaxed),
                    _ => {}
                }
                gst::PadProbeReturn::Ok
            });
        }
        let mut tracks = Vec::new();
        for i in 0.. {
            let (Some(source), Some(encoder)) = (pipeline.by_name(&format!("asrc{i}")), pipeline.by_name(&format!("aenc{i}")))
            else { break };
            let Some(pad) = encoder.static_pad("sink") else { continue };
            let ended = Arc::new(AtomicBool::new(false));
            let (stop, done, v_end, v_done) = (stop_at.clone(), ended.clone(), video_end.clone(), video_done.clone());
            pad.add_probe(gst::PadProbeType::BUFFER, move |pad, info| {
                let stop = stop.load(Ordering::Relaxed);
                if stop == u64::MAX {
                    return gst::PadProbeReturn::Ok;
                }
                if done.load(Ordering::Relaxed) {
                    return gst::PadProbeReturn::Drop;
                }
                let buffer_end = info.buffer().and_then(|b| b.pts().map(|t| t.nseconds() + b.duration().map(|d| d.nseconds()).unwrap_or(0)));
                let Some(buffer_end) = buffer_end else { return gst::PadProbeReturn::Ok };
                if buffer_end <= stop {
                    return gst::PadProbeReturn::Ok;
                }
                // Past the stop: the video's last pictures may still be on their way to its encoder. Hold this
                // buffer (the source keeps buffering meanwhile) until the video's end is known, at most VIDEO_END_WAIT.
                let waiting = Instant::now();
                while !v_done.load(Ordering::Relaxed) && waiting.elapsed() < VIDEO_END_WAIT {
                    std::thread::sleep(Duration::from_millis(5));
                }
                let end = stop.max(v_end.load(Ordering::Relaxed));
                // A buffer that would run past the video's end is not kept: the encoder still pads the last packet.
                if buffer_end > end {
                    done.store(true, Ordering::Relaxed);
                    pad.send_event(gst::event::Eos::new());
                    return gst::PadProbeReturn::Drop;
                }
                gst::PadProbeReturn::Ok
            });
            tracks.push((source, ended));
        }
        AudioDrain { stop_at, video_end, video_done, tracks }
    }

    /// The stop: the video ends now, the audio once it reaches this moment.
    fn stop(&self, pipeline: &gst::Pipeline) {
        let now = pipeline.current_running_time().map(|t| t.nseconds()).unwrap_or(0);
        self.stop_at.store(now, Ordering::Relaxed);
        if self.tracks.is_empty() {
            pipeline.send_event(gst::event::Eos::new());
            return;
        }
        let audio: Vec<&gst::Element> = self.tracks.iter().map(|(source, _)| source).collect();
        let mut sources = pipeline.iterate_sources();
        while let Ok(Some(source)) = sources.next() {
            if !audio.contains(&&source) {
                source.send_event(gst::event::Eos::new());
            }
        }
    }

    /// The stop's time in the file and where the video ended (s), for the "stopped" report.
    fn ends(&self) -> (Option<f64>, Option<f64>) {
        let stop = self.stop_at.load(Ordering::Relaxed);
        let video = self.video_end.load(Ordering::Relaxed);
        ((stop != u64::MAX).then(|| stop as f64 / 1e9), (video > 0).then(|| video as f64 / 1e9))
    }

    /// Past the limit: end every audio track that has not reached the stop time where it is. Returns how many.
    fn give_up(&self) -> usize {
        let mut ended = 0;
        for (source, done) in &self.tracks {
            if !done.swap(true, Ordering::Relaxed) {
                source.send_event(gst::event::Eos::new());
                ended += 1;
            }
        }
        ended
    }
}

/// The capture element for an audio spec.
///
/// A source (`mic`, `mic:<name>`) is read through the pulse layer with a deep buffer. pipewiresrc is a native graph
/// client: its stream has to run in every graph cycle, and when the recorder does not get the CPU in time (a VM has
/// no realtime threads, and a take's encoder fills every core) that cycle's audio is gone. The default VM, s04 take
/// 2026-12-11: a 1024-sample quantum, recorded through pipewiresrc, lost 7-110 whole quanta per minute of voice
/// while a pulse reader of the same source lost none. pipewire-pulse keeps what a reader has not taken yet in its
/// own process (which runs at the daemon's priority), and `buffer-time` lets it hold 2 s of it.
///
/// The desktop monitor stays on pipewiresrc: through the pulse layer, about one take in three lost its desktop
/// audio 1.1 s in (pulsesrc stopped delivering; measured on a test laptop, 2026-12-03: pulsesrc 11/16 complete,
/// pipewiresrc 26/26).
fn audio_source(spec: &str, device: &str, pipewire: bool) -> String {
    let pulse = |device: &str| format!(
        "pulsesrc device=\"{device}\" do-timestamp=true provide-clock=false buffer-time={SOURCE_BUFFER_US} latency-time=20000");
    let microphone = |device: &str| format!("{} client-name=\"{RECORDER_CLIENT_NAME}\"", pulse(device));
    if !pipewire {
        return if spec == "desktop" { pulse(device) } else { microphone(device) };
    }
    match spec {
        // the default output's monitor (follows the default sink)
        "desktop" => "pipewiresrc stream-properties=\"props,stream.capture.sink=true\" do-timestamp=true".to_string(),
        // the default input: pulsesrc without a device follows it
        "mic" => microphone(device).replace(" device=\"@DEFAULT_SOURCE@\"", ""),
        _ => microphone(device),
    }
}

fn safe_token(text: &str) -> Result<&str, String> {
    if text.is_empty() || text.contains(|c: char| c == '"' || c == '!' || c.is_whitespace()) {
        Err(format!("invalid source name '{}'", text))
    } else {
        Ok(text)
    }
}

struct Attempt {
    description: String,
    source_name: &'static str,
    encoder_name: &'static str,
}

fn video_source_variants(video: &VideoSource, portal: Option<&PortalStream>, opts: &RecordOptions)
    -> Result<Vec<(&'static str, String)>, String> {
    Ok(match video {
        VideoSource::None => vec![],
        VideoSource::Portal { .. } => {
            let stream = portal.ok_or("portal stream missing")?;
            let node = stream.pipewire_node;
            // The upstream source can pass dma-bufs straight to the GPU encoder; ours
            // maps into system memory and is the proven fallback. A crop needs
            // system memory, so it uses ours directly.
            let mut list = Vec::new();
            let upstream = is_element_available("pipewiresrc") && opts.crop.is_none();
            if opts.source != "appmage" && upstream {
                list.push(("pipewiresrc", format!(
                    "pipewiresrc name=vsrc fd={{fd}} path={node} do-timestamp=true keepalive-time=1000 always-copy=false")));
            }
            if opts.source != "pipewiresrc" {
                list.push(("appmagepipewiresrc", format!(
                    "appmagepipewiresrc name=vsrc fd={{fd}} node-id={node} do-timestamp=true")));
            }
            list
        }
        VideoSource::V4l2(device) => vec![("v4l2src", format!(
            "v4l2src name=vsrc device=\"{}\" do-timestamp=true ! decodebin", safe_token(device)?))],
        VideoSource::PipeWireCamera(node) => vec![("pipewiresrc-camera", format!(
            "pipewiresrc name=vsrc target-object=\"{}\" do-timestamp=true ! decodebin", safe_token(node)?))],
    })
}

fn build_attempts(video: &VideoSource, portal: Option<&PortalStream>, opts: &RecordOptions)
    -> Result<Vec<Attempt>, String> {
    let mut audio = String::new();
    for (i, spec) in opts.audio.iter().enumerate() {
        audio.push(' ');
        audio.push_str(&audio_chain(spec, i)?);
    }
    // Robust MP4: the header is rewritten every second into reserved space, so a killed recorder still leaves a
    // playable file. (Fragmented MP4 failed on still windows: one-frame fragments trip a qtmux rounding bug.)
    let reserve_ns = (opts.max_seconds.unwrap_or(12.0 * 3600.0).max(60.0) * 1.0e9) as u64;
    let mux = format!("mp4mux name=mux reserved-max-duration={reserve_ns} reserved-moov-update-period=1000000000 \
                       ! filesink name=sink sync=false");
    let sources = video_source_variants(video, portal, opts)?;
    if sources.is_empty() {
        if opts.audio.is_empty() {
            return Err("nothing to record: no video and no audio".into());
        }
        return Ok(vec![Attempt { description: format!("{mux}{audio}"), source_name: "none", encoder_name: "none" }]);
    }
    let chains = encode_chains(opts);
    if chains.is_empty() {
        return Err("no H.264 encoder available (vah264enc, x264enc or openh264enc)".into());
    }
    let crop = if opts.crop.is_some() { " ! videocrop name=crop" } else { "" };
    let mut attempts = Vec::new();
    for (source_name, source) in &sources {
        for (encoder_name, chain) in &chains {
            let pace = paced(opts.fps, encoder_name);
            attempts.push(Attempt {
                description: format!("{mux}{audio} {}", video_tail(source, crop, &pace, chain)),
                source_name,
                encoder_name,
            });
        }
    }
    Ok(attempts)
}

/// Source to muxer. The queue in front of the encoder drops the oldest pictures when the encoder falls behind:
/// blocking there let a busy CPU's software encoder lag further every second (videorate fills each gap it sees
/// with copies), and the lag was drained only after the stop -- a 176 s Studio take on the default VM was still
/// writing 23 s after it ended (2026-12-10, openh264enc, b3 take 4). Dropped pictures show as the last one held,
/// as a lagging encoder already showed them, and every picture keeps its real time.
fn video_tail(source: &str, crop: &str, pace: &str, chain: &str) -> String {
    format!("{source}{crop}{pace} ! queue leaky=downstream max-size-buffers=8 max-size-bytes=0 max-size-time=0 \
             ! {chain} ! queue ! mux.")
}

/// Threads for software colour conversion and encoding: the cores there are, at most 4.
fn encode_threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1).clamp(1, 4)
}

/// A steady frame rate. Screen sources send a frame only when something changed (and a keep-alive copy each
/// second when idle), so a still desktop gave 8 frames in 5 s. videorate repeats the last picture up to the
/// recording rate; software encoders get at most 30 fps so a busy CPU keeps up. Any memory type passes
/// (dma-bufs stay on the GPU path).
fn paced(fps: u32, encoder: &str) -> String {
    let cap = if encoder == "vah264enc" { 120 } else { 30 };
    let rate = fps.clamp(1, cap);
    format!(" ! videorate skip-to-first=true ! video/x-raw(ANY),framerate={rate}/1")
}

/// Every video buffer is stamped with the pipeline's running time when it leaves the source, whatever the
/// source put there. Upstream pipewiresrc keeps the compositor's own frame time when it has one, and do-timestamp
/// then does nothing: 2026-12-06 a 5 s screen recording claimed 112,111 s (deltas of 140,000 s between frames),
/// and paused pieces could not be joined. Times only move forward.
fn stamp_running_time(source: &gst::Element) {
    let Some(pad) = source.static_pad("src") else { return };
    let element = source.clone();
    let last = Arc::new(AtomicU64::new(u64::MAX));
    pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
        let Some(now) = element.current_running_time() else { return gst::PadProbeReturn::Ok };
        let previous = last.load(Ordering::Relaxed);
        let mut ns = now.nseconds();
        if previous != u64::MAX && ns <= previous {
            ns = previous + 1;
        }
        last.store(ns, Ordering::Relaxed);
        if let Some(buffer) = info.buffer_mut() {
            let buffer = buffer.make_mut();
            buffer.set_pts(gst::ClockTime::from_nseconds(ns));
            buffer.set_dts(gst::ClockTime::from_nseconds(ns));
            buffer.set_duration(gst::ClockTime::NONE);
        }
        gst::PadProbeReturn::Ok
    });
}

#[cfg(test)]
thread_local! {
    static TEST_HOOK: std::cell::RefCell<Option<Box<dyn Fn(&gst::Element)>>> = std::cell::RefCell::new(None);
}

enum AttemptResult {
    /// Failed before the first frame: the next variant may work.
    NotStarted(String),
    /// The pipeline would not even start (the source refused): other encoders will not help.
    SourceFailed(String),
    Finished,
    Failed(String),
}

/// What to cut from a picture of `size` for `region`, given in the units of `reference`: left, top, right, bottom.
/// The region begins at its own first pixel, also at 125 %, where that pixel can be odd: the picture is still RGB here.
/// Only the size has to be even, for the encoders.
fn crop_edges(size: [i32; 2], region: [f64; 4], reference: Option<[f64; 2]>) -> [i32; 4] {
    let units = reference.unwrap_or([size[0] as f64, size[1] as f64]);
    let even = |v: i32| v / 2 * 2;
    let along = |axis: usize| {
        let (whole, scale) = (size[axis], size[axis] as f64 / units[axis].max(1.0));
        let start = ((region[axis] * scale).round() as i32).clamp(0, (whole - 2).max(0));
        let length = even((region[axis + 2] * scale).round() as i32).clamp(2, even(whole - start).max(2));
        (start, whole - start - length)
    };
    let ((left, right), (top, bottom)) = (along(0), along(1));
    [left, top, right, bottom]
}

fn set_crop(crop_el: &gst::Element, caps: &gst::CapsRef, region: [f64; 4], reference: Option<[f64; 2]>) {
    let Some(s) = caps.structure(0) else { return };
    let (Ok(w), Ok(h)) = (s.get::<i32>("width"), s.get::<i32>("height")) else { return };
    for (edge, cut) in ["left", "top", "right", "bottom"].into_iter().zip(crop_edges([w, h], region, reference)) {
        crop_el.set_property(edge, cut);
    }
}

fn run_attempt(attempt: &Attempt, opts: &RecordOptions, portal_fd: Option<i32>, stop: Arc<AtomicBool>)
    -> AttemptResult {
    let fd = match portal_fd {
        Some(fd) => {
            let dup = unsafe { libc::dup(fd) };
            if dup < 0 {
                return AttemptResult::Failed("cannot duplicate the portal descriptor".into());
            }
            Some(dup)
        }
        None => None,
    };
    let description = attempt.description.replace("{fd}", &fd.unwrap_or(-1).to_string());
    let pipeline = match gst::parse::launch(&description).map(|e| e.downcast::<gst::Pipeline>()) {
        Ok(Ok(p)) => p,
        Ok(Err(_)) => return AttemptResult::NotStarted("not a pipeline".into()),
        Err(e) => return AttemptResult::NotStarted(format!("{}", e)),
    };
    pipeline.use_clock(Some(&gst::SystemClock::obtain()));
    if let Some(sink) = pipeline.by_name("sink") {
        sink.set_property("location", opts.out.to_string_lossy().to_string());
    }
    #[cfg(test)]
    if let Some(bad) = pipeline.by_name("bad").or_else(|| pipeline.by_name("asrc0")) {
        TEST_HOOK.with(|hook| if let Some(f) = hook.borrow().as_ref() { f(&bad) });
    }
    if let Some(source) = pipeline.by_name("vsrc") {
        stamp_running_time(&source);
    }
    if let (Some(crop_el), Some(region)) = (pipeline.by_name("crop"), opts.crop) {
        let reference = opts.crop_reference;
        let el = crop_el.clone();
        if let Some(pad) = crop_el.static_pad("sink") {
            pad.add_probe(gst::PadProbeType::EVENT_DOWNSTREAM, move |_, info| {
                if let Some(gst::PadProbeData::Event(ev)) = &info.data {
                    if let gst::EventView::Caps(c) = ev.view() {
                        set_crop(&el, c.caps(), region, reference);
                    }
                }
                gst::PadProbeReturn::Ok
            });
        }
    }

    // Count frames and note when the first one reaches the encoder.
    let frames = Arc::new(AtomicU64::new(0));
    let first_ns = Arc::new(AtomicU64::new(0));
    let probe_el = pipeline.by_name("enc").or_else(|| pipeline.by_name("aenc0"));
    if let Some(pad) = probe_el.and_then(|e| e.static_pad("sink")) {
        let (frames, first_ns) = (frames.clone(), first_ns.clone());
        pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            if frames.fetch_add(1, Ordering::Relaxed) == 0 {
                first_ns.store(monotonic_ns(), Ordering::Relaxed);
            }
            gst::PadProbeReturn::Ok
        });
    }

    let drain = AudioDrain::install(&pipeline);
    let bus = pipeline.bus().expect("pipeline has a bus");
    if pipeline.set_state(gst::State::Playing).is_err() {
        let _ = pipeline.set_state(gst::State::Null);
        return AttemptResult::SourceFailed(first_error(&bus).unwrap_or_else(|| "could not start".into()));
    }

    let started_at = Instant::now();
    let mut announced = false;
    let mut result = AttemptResult::Finished;
    let mut eos_sent: Option<Instant> = None;
    let mut drain_given_up = false;
    let mut first_frame_at: Option<Instant> = None;
    loop {
        if !announced && first_ns.load(Ordering::Relaxed) > 0 {
            announced = true;
            FIRST_FRAME.store(true, Ordering::Relaxed);
            FIRST_FRAME_NS.store(monotonic_ns(), Ordering::Relaxed);
            let base = pipeline.base_time().map(|t| t.nseconds()).unwrap_or(0);
            emit(json!({
                "event": "started", "file": opts.out, "source": attempt.source_name,
                "encoder": attempt.encoder_name, "video": opts.video, "audio": opts.audio,
                "baseTimeMonotonicNs": base, "firstFrameMonotonicNs": first_ns.load(Ordering::Relaxed),
                "colorimetry": "bt709-limited", "container": "mp4-robust",
            }));
        }
        if !announced && started_at.elapsed() > Duration::from_secs(8) {
            result = AttemptResult::NotStarted("no frames within 8 s".into());
            break;
        }
        // The time limit counts from the first frame; before it, the 8 s start limit applies.
        if announced && first_frame_at.is_none() {
            first_frame_at = Some(Instant::now());
        }
        let over_time = match (opts.max_seconds, first_frame_at) {
            (Some(m), Some(t)) => t.elapsed().as_secs_f64() >= m,
            _ => false,
        };
        if eos_sent.is_none() && (stop.load(Ordering::Relaxed) || over_time) {
            if !announced {
                result = AttemptResult::Failed("stopped before the first frame".into());
                break;
            }
            drain.stop(&pipeline);
            eos_sent = Some(Instant::now());
            if STOP_REQUESTED_NS.load(Ordering::Relaxed) == 0 {
                STOP_REQUESTED_NS.store(monotonic_ns(), Ordering::Relaxed);
            }
        }
        // The length recorded when the stop came, not a clock that keeps running while the end is written.
        let recorded = match (first_frame_at, eos_sent) {
            (Some(first), Some(stopped)) => stopped.saturating_duration_since(first),
            _ => Duration::ZERO,
        };
        if !drain_given_up && eos_sent.map(|t| t.elapsed() > AUDIO_DRAIN_LIMIT).unwrap_or(false) {
            drain_given_up = true;
            let ended = drain.give_up();
            if ended > 0 {
                emit(json!({"event": "warning", "message": format!(
                    "{ended} audio track(s) did not reach the stop time within {} s; ended where they were",
                    AUDIO_DRAIN_LIMIT.as_secs())}));
            }
        }
        let limit = finish_limit(recorded);
        if eos_sent.map(|t| t.elapsed() > limit).unwrap_or(false) {
            result = AttemptResult::Failed(format!("the file did not finish within {} s of stopping", limit.as_secs()));
            break;
        }
        if let Some(msg) = bus.timed_pop_filtered(gst::ClockTime::from_mseconds(100),
            &[gst::MessageType::Error, gst::MessageType::Eos, gst::MessageType::Element]) {
            if let Some(event) = level_event(&msg) {
                emit(event);
                continue;
            }
            match msg.view() {
                gst::MessageView::Eos(_) => break,
                gst::MessageView::Error(err) => {
                    let text = format!("{} ({})", err.error(),
                        err.debug().map(|d| d.to_string()).unwrap_or_default());
                    result = if announced { AttemptResult::Failed(text) } else { AttemptResult::NotStarted(text) };
                    break;
                }
                _ => {}
            }
        }
    }
    let _ = pipeline.set_state(gst::State::Null);
    if let AttemptResult::Finished = result {
        emit(json!({
            "event": "stopped", "file": opts.out, "frames": frames.load(Ordering::Relaxed),
            "seconds": started_at.elapsed().as_secs_f64(),
            // file times: the audio runs to the later of the two (the screen may not have changed since its last picture)
            "stopAt": drain.ends().0, "videoEnd": drain.ends().1,
        }));
    }
    result
}

/// How long the end of a recording may take to drain and write after a stop: 10 s, plus 3 s for each minute recorded,
/// at most 100 s (below the session's own 120 s cap, so this reason is the one reported). A fixed 10 s failed
/// several-minute Studio takes (2026-12-09/10, on a test VM and a test laptop).
fn finish_limit(recorded: Duration) -> Duration {
    (Duration::from_secs(10) + recorded / 20).min(Duration::from_secs(100))
}

fn first_error(bus: &gst::Bus) -> Option<String> {
    bus.timed_pop_filtered(gst::ClockTime::from_mseconds(500), &[gst::MessageType::Error])
        .and_then(|msg| match msg.view() {
            gst::MessageView::Error(err) => Some(err.error().to_string()),
            _ => None,
        })
}

/// Set when the first frame reached the encoder / when a stop was requested (ns on CLOCK_MONOTONIC).
static FIRST_FRAME: AtomicBool = AtomicBool::new(false);
static FIRST_FRAME_NS: AtomicU64 = AtomicU64::new(0);
static STOP_REQUESTED_NS: AtomicU64 = AtomicU64::new(0);

/// How long after a stop request the watchdog lets the recorder run: the end-of-stream wait for what was recorded
/// (finish_limit) plus 5 s, so the recording loop gives its own reason first. A fixed 12 s cut a 4-minute voice take
/// (finish_limit 22 s) at stop, 2026-12-10 default b2. At most 105 s, below the session's 120 s cap.
fn watchdog_stop_limit(first_frame_ns: u64, stop_ns: u64) -> Duration {
    let recorded = if first_frame_ns > 0 { Duration::from_nanos(stop_ns.saturating_sub(first_frame_ns)) } else { Duration::ZERO };
    finish_limit(recorded) + Duration::from_secs(5)
}

/// GStreamer can block inside a source's start (a portal stream that never negotiates), where neither the start
/// limit nor a stop request is ever checked. The file is crash-safe, so the watchdog reports and exits instead.
fn spawn_watchdog() {
    std::thread::spawn(|| {
        let began = Instant::now();
        loop {
            std::thread::sleep(Duration::from_millis(250));
            let stop_ns = STOP_REQUESTED_NS.load(Ordering::Relaxed);
            if stop_ns > 0 {
                let limit = watchdog_stop_limit(FIRST_FRAME_NS.load(Ordering::Relaxed), stop_ns);
                if Duration::from_nanos(monotonic_ns().saturating_sub(stop_ns)) > limit {
                    emit(json!({"event": "error", "message": format!("the recorder did not stop within {} s; the file keeps what was written", limit.as_secs())}));
                    std::process::exit(3);
                }
            }
            if !FIRST_FRAME.load(Ordering::Relaxed) && began.elapsed() > Duration::from_secs(45) {
                emit(json!({"event": "error", "message": "no frames within 45 s; the source never started"}));
                std::process::exit(2);
            }
        }
    });
}

pub async fn run(opts: RecordOptions) -> i32 {
    spawn_watchdog();
    match run_inner(opts).await {
        Ok(()) => 0,
        Err(message) => {
            let code = (message == SCREEN_OFF).then_some("screen-off");
            emit(json!({"event": "error", "message": message, "code": code}));
            2
        }
    }
}

/// The recorded screen is off and does not come on.
const SCREEN_OFF: &str = "the screen is off, so there is no picture to record";

/// Holds the screen on for a recording of it. A compositor that can't is no reason not to record.
async fn keep_screen_on(target: &Option<serde_json::Value>) -> Result<(), String> {
    let wanted = target.as_ref().filter(|target| target["type"] == "output").and_then(|target| target["name"].as_str()).map(str::to_string);
    let held = tokio::task::spawn_blocking(move || {
        let connection = wayland_client::Connection::connect_to_env().map_err(|error| error.to_string())?;
        crate::screen_on::keep_on(connection, wanted, |on| emit(json!({"event": "screen", "on": on})))
    });
    match held.await.map_err(|error| error.to_string())? {
        Ok(true) => Ok(()),
        Ok(false) => Err(SCREEN_OFF.into()),
        Err(error) => {
            tracing::warn!(%error, "the screen can't be kept on during this recording");
            Ok(())
        }
    }
}

async fn run_inner(opts: RecordOptions) -> Result<(), String> {
    let video = parse_video(&opts.video)?;
    let cursor = cursor_mode(&opts.cursor)?;
    if let Some(parent) = opts.out.parent() {
        if !parent.as_os_str().is_empty() && !parent.is_dir() {
            return Err(format!("folder {} does not exist", parent.display()));
        }
    }

    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        tokio::spawn(async move {
            use tokio::signal::unix::{signal, SignalKind};
            let (Ok(mut int), Ok(mut term)) = (signal(SignalKind::interrupt()), signal(SignalKind::terminate()))
            else { return };
            tokio::select! { _ = int.recv() => {}, _ = term.recv() => {} }
            stop.store(true, Ordering::Relaxed);
            STOP_REQUESTED_NS.store(monotonic_ns(), Ordering::Relaxed);
        });
    }

    let portal_stream = if let VideoSource::Portal { types, target } = &video {
        keep_screen_on(target).await?;
        if let Some(target) = target {
            portal::queue_capture_target(target)?;
        }
        let types = *types;
        Some(tokio::task::spawn_blocking(move || PortalScreenCast::create_stream_with(types, cursor))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("screen-share portal: {}", e))?)
    } else {
        None
    };

    let attempts = build_attempts(&video, portal_stream.as_ref(), &opts)?;
    let fd = portal_stream.as_ref().map(|s| s.pipewire_fd);
    let session = portal_stream.as_ref().map(|s| s.session_handle.clone());
    let opts_for_run = opts.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let mut last = String::from("no attempt");
        let mut dead_sources: Vec<&str> = Vec::new();
        for attempt in &attempts {
            if dead_sources.contains(&attempt.source_name) {
                continue;
            }
            match run_attempt(attempt, &opts_for_run, fd, stop.clone()) {
                AttemptResult::Finished => return Ok(()),
                AttemptResult::Failed(e) => return Err(e),
                AttemptResult::SourceFailed(e) => {
                    tracing::warn!(source = attempt.source_name, error = %e, "recording source did not start");
                    dead_sources.push(attempt.source_name);
                    let _ = std::fs::remove_file(&opts_for_run.out);
                    last = format!("{}: {}", attempt.source_name, e);
                }
                AttemptResult::NotStarted(e) => {
                    tracing::warn!(source = attempt.source_name, encoder = attempt.encoder_name, error = %e,
                        "recording variant did not start; trying the next one");
                    let _ = std::fs::remove_file(&opts_for_run.out);
                    last = format!("{}/{}: {}", attempt.source_name, attempt.encoder_name, e);
                }
            }
        }
        Err(format!("could not start recording: {}", last))
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Some(handle) = session {
        let _ = tokio::task::spawn_blocking(move || PortalScreenCast::close_session(&handle)).await;
    }
    if let Some(fd) = fd {
        unsafe { libc::close(fd) };
    }
    outcome
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_recorded_area_begins_with_its_own_first_pixel_at_every_scale() {
        // The screen is 1920 × 1080 pixels; the area is given in the units of its scale.
        for (percent, left, width) in [(100, 100, 320), (125, 125, 400), (150, 150, 480), (200, 200, 640)] {
            let units = [1920.0 * 100.0 / percent as f64, 1080.0 * 100.0 / percent as f64];
            let [l, t, r, b] = super::crop_edges([1920, 1080], [100.0, 100.0, 320.0, 240.0], Some(units));
            assert_eq!((l, t), (left, left), "{percent} %");
            assert_eq!((1920 - l - r, 1080 - t - b), (width, width * 3 / 4), "{percent} %");
        }
    }

    #[test]
    fn a_recorded_area_has_an_even_size_and_stays_on_the_screen() {
        for region in [[101.0, 33.0, 33.0, 21.0], [1535.0, 863.0, 50.0, 50.0], [-5.0, -5.0, 2000.0, 2000.0], [1.0, 1.0, 1535.0, 863.0]] {
            let [l, t, r, b] = super::crop_edges([1920, 1080], region, Some([1536.0, 864.0]));
            assert!([l, t, r, b].iter().all(|cut| *cut >= 0), "{region:?}: {l} {t} {r} {b}");
            assert!((1920 - l - r) % 2 == 0 && (1080 - t - b) % 2 == 0 && l + r < 1920 && t + b < 1080, "{region:?}");
        }
    }

    #[test]
    fn watchdog_waits_for_the_finish_limit_plus_a_margin() {
        use std::time::Duration;
        let s = 1_000_000_000u64;
        // A 4-minute take: the end may take 22 s, so the watchdog waits 27 s (it cut it at 12 s, 2026-12-10 b2).
        assert_eq!(super::watchdog_stop_limit(100 * s, 340 * s), Duration::from_secs(27));
        // Before the first frame: the plain 10 s, plus the margin.
        assert_eq!(super::watchdog_stop_limit(0, 340 * s), Duration::from_secs(15));
        // Never past 105 s, below the session's 120 s.
        assert_eq!(super::watchdog_stop_limit(s, 50_000 * s), Duration::from_secs(105));
        // Always later than the recording loop's own limit for the same take.
        for minutes in [0u64, 1, 4, 12, 60] {
            let recorded = Duration::from_secs(minutes * 60);
            assert!(super::watchdog_stop_limit(s, s + recorded.as_nanos() as u64) > super::finish_limit(recorded));
        }
    }

    #[test]
    fn finish_limit_grows_with_the_recording_within_a_cap() {
        use std::time::Duration;
        assert_eq!(super::finish_limit(Duration::from_secs(0)), Duration::from_secs(10));
        assert_eq!(super::finish_limit(Duration::from_secs(12 * 60)), Duration::from_secs(46));
        assert_eq!(super::finish_limit(Duration::from_secs(12 * 3600)), Duration::from_secs(100));
    }

    use super::*;

    #[test]
    fn parses_sources_and_numbers() {
        assert!(matches!(parse_video("none"), Ok(VideoSource::None)));
        assert!(matches!(parse_video("window:abc"), Ok(VideoSource::Portal { types: 2, .. })));
        assert!(matches!(parse_video("camera:/dev/video0"), Ok(VideoSource::V4l2(d)) if d == "/dev/video0"));
        assert!(matches!(parse_video("camera:pw:cam1"), Ok(VideoSource::PipeWireCamera(n)) if n == "cam1"));
        assert!(parse_video("window:").is_err());
        assert_eq!(parse_numbers::<4>("1, 2,3,4.5").unwrap(), [1.0, 2.0, 3.0, 4.5]);
        assert!(parse_numbers::<2>("1,2,3").is_err());
        assert!(audio_chain("mic:bad name", 0).is_err());
        assert!(audio_source("desktop", "@DEFAULT_MONITOR@", false).contains("@DEFAULT_MONITOR@"));
        assert!(audio_source("desktop", "@DEFAULT_MONITOR@", true).contains("stream.capture.sink=true"));
        assert!(!audio_source("mic", "@DEFAULT_SOURCE@", true).contains("capture.sink"));
    }

    /// A source is read through the pulse layer with a deep buffer, never as a native graph client: on a VM under a
    /// take's encoder load pipewiresrc lost whole quanta (2026-12-11, default s04). The desktop monitor stays native.
    #[test]
    fn sources_are_read_with_a_deep_buffer() {
        for (spec, device) in [("mic:appmage_showcase_take_source", "appmage_showcase_take_source"), ("mic", "@DEFAULT_SOURCE@")] {
            let src = audio_source(spec, device, true);
            assert!(src.starts_with("pulsesrc "), "{spec}: {src}");
            assert!(!src.contains("pipewiresrc"), "{spec}: {src}");
            assert!(src.contains(&format!("buffer-time={}", SOURCE_BUFFER_US)), "{spec}: {src}");
            assert!(SOURCE_BUFFER_US >= 1_000_000);
        }
        assert!(audio_source("mic:usb-mic", "usb-mic", true).contains("device=\"usb-mic\""));
        assert!(!audio_source("mic", "@DEFAULT_SOURCE@", true).contains("device="));
        assert!(audio_source("desktop", "@DEFAULT_MONITOR@", true).starts_with("pipewiresrc "));
        assert!(audio_source("desktop", "@DEFAULT_MONITOR@", false).contains("buffer-time="));
        let chain = audio_chain("mic:appmage_showcase_take_source", 0).unwrap();
        assert!(chain.starts_with("pulsesrc device=\"appmage_showcase_take_source\""), "{chain}");
    }

    /// Each track says how loud it is, under its own number; silence is null.
    #[test]
    fn a_track_says_how_loud_it_is() {
        gst::init().unwrap();
        if !is_element_available("level") || !is_element_available("audiotestsrc") {
            return;
        }
        assert!(audio_chain("mic", 1).unwrap().contains("level name=alevel1"));
        for (volume, index, expected) in [("0.5", 0usize, Some(-6.0)), ("0.0", 3, None)] {
            let pipeline = gst::parse::launch(&format!(
                "audiotestsrc num-buffers=40 volume={volume} ! audio/x-raw,rate=48000,channels=2{} ! fakesink", level_meter(index)))
                .unwrap().downcast::<gst::Pipeline>().unwrap();
            pipeline.set_state(gst::State::Playing).unwrap();
            let bus = pipeline.bus().unwrap();
            let mut events = Vec::new();
            while let Some(msg) = bus.timed_pop(gst::ClockTime::from_seconds(5)) {
                if let Some(event) = level_event(&msg) { events.push(event); }
                if matches!(msg.view(), gst::MessageView::Eos(_) | gst::MessageView::Error(_)) { break; }
            }
            let _ = pipeline.set_state(gst::State::Null);
            let event = events.last().expect("no level was measured");
            assert_eq!(event["track"], index);
            match expected {
                Some(db) => assert!((event["peak"].as_f64().unwrap() - db).abs() < 0.5, "{event}"),
                None => assert!(event["peak"].is_null(), "{event}"),
            }
        }
    }

    /// The panel's microphone sign names the recorder; as "appmage-streamd" it was taken for the remote desktop.
    #[test]
    fn a_microphone_track_carries_the_recorders_name() {
        for (spec, device) in [("mic", "@DEFAULT_SOURCE@"), ("mic:usb-mic", "usb-mic")] {
            for pipewire in [true, false] {
                assert!(audio_source(spec, device, pipewire).contains("client-name=\"AppMageOS recorder\""), "{spec}");
            }
        }
        assert!(!audio_source("desktop", "@DEFAULT_MONITOR@", true).contains("client-name"));
        gst::init().unwrap();
        if let Ok(measuring) = measuring_chain("mic", 0) {
            assert!(measuring.contains("client-name=\"AppMageOS sound check\"") && !measuring.contains("recorder"), "{measuring}");
        }
    }

    #[test]
    fn records_audio_only_and_software_video_to_mp4() {
        gst::init().unwrap();
        // A synthetic source stands in for the portal: the encode/mux tail is the same.
        let dir = std::env::temp_dir().join(format!("appmage-record-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("t.mp4");
        let opts = RecordOptions {
            out: out.clone(), video: "none".into(), audio: vec![], cursor: "hidden".into(), fps: 30,
            bitrate_kbps: 2000, crop: None, crop_reference: None, source: "auto".into(),
            encoder: "software".into(), max_seconds: Some(1.0),
        };
        let chains = encode_chains(&opts);
        if chains.is_empty() {
            return; // no software H.264 encoder in this environment
        }
        let attempt = Attempt {
            description: format!(
                "mp4mux name=mux reserved-max-duration=60000000000 reserved-moov-update-period=1000000000 ! filesink name=sink sync=false \
                 videotestsrc is-live=true pattern=smpte ! video/x-raw,width=320,height=240,framerate=30/1 \
                 ! {} ! queue ! mux.", chains[0].1),
            source_name: "test", encoder_name: chains[0].0,
        };
        let result = run_attempt(&attempt, &opts, None, Arc::new(AtomicBool::new(false)));
        assert!(matches!(result, AttemptResult::Finished), "recording did not finish");
        assert!(std::fs::metadata(&out).map(|m| m.len() > 1000).unwrap_or(false), "no file written");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_slow_encoder_does_not_fall_behind_so_the_stop_finishes_at_once() {
        gst::init().unwrap();
        let dir = std::env::temp_dir().join(format!("appmage-record-slow-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("s.mp4");
        let opts = RecordOptions {
            out: out.clone(), video: "none".into(), audio: vec![], cursor: "hidden".into(), fps: 30,
            bitrate_kbps: 2000, crop: None, crop_reference: None, source: "auto".into(),
            encoder: "software".into(), max_seconds: Some(3.0),
        };
        let chains = encode_chains(&opts);
        if chains.is_empty() {
            return;
        }
        // An encoder that manages half the frame rate (60 ms a picture), as a busy CPU's software encoder did.
        let slow = format!("identity sleep-time=60000 ! {}", chains[0].1);
        let attempt = Attempt {
            description: format!(
                "mp4mux name=mux reserved-max-duration=60000000000 reserved-moov-update-period=1000000000 ! filesink name=sink sync=false {}",
                video_tail("videotestsrc is-live=true pattern=ball ! video/x-raw,width=320,height=240,framerate=30/1",
                    "", &paced(opts.fps, chains[0].0), &slow)),
            source_name: "test", encoder_name: chains[0].0,
        };
        let started = std::time::Instant::now();
        let result = run_attempt(&attempt, &opts, None, Arc::new(AtomicBool::new(false)));
        let took = started.elapsed().as_secs_f64();
        assert!(matches!(result, AttemptResult::Finished), "recording did not finish");
        let (seconds, _) = probe_mp4(&out);
        assert!(took < 4.2, "a 3 s recording took {took:.1} s to finish: the encoder's backlog was drained after the stop");
        assert!(seconds > 2.5, "the file covers {seconds} s of a 3 s recording");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Records 3 s of a moving picture and the real audio chain fed from a source `behind_ns` behind real time (as
    /// pulsesrc reads a source whose server holds what it has not taken yet; whatever is still behind at an
    /// end-of-stream is lost, like that backlog), optionally through a slow video encoder. Returns where the video and
    /// the audio end in the file and how long the recording took.
    fn record_with_audio_behind(tag: &str, behind_ns: u64, slow_video: bool) -> Option<(f64, f64, f64)> {
        use gstreamer_app::AppSrc;
        gst::init().unwrap();
        let dir = std::env::temp_dir().join(format!("appmage-record-drain-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("d.mp4");
        let opts = RecordOptions {
            out: out.clone(), video: "none".into(), audio: vec!["mic".into()], cursor: "hidden".into(), fps: 30,
            bitrate_kbps: 2000, crop: None, crop_reference: None, source: "auto".into(),
            encoder: "software".into(), max_seconds: Some(3.0),
        };
        let chains = encode_chains(&opts);
        if chains.is_empty() || !is_element_available("appsrc") {
            return None;
        }
        let chain = audio_chain("mic", 0).unwrap();
        let tail = &chain[chain.find(" name=asrc0").unwrap()..];
        let source = "appsrc is-live=true format=time do-timestamp=false \
                      caps=audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved";
        // A busy encoder (60 ms a picture): the video's last pictures reach it well after the stop.
        let video_chain = if slow_video { format!("identity sleep-time=60000 ! {}", chains[0].1) } else { chains[0].1.clone() };
        let attempt = Attempt {
            description: format!(
                "mp4mux name=mux reserved-max-duration=60000000000 reserved-moov-update-period=1000000000 ! filesink name=sink sync=false {} {source}{tail}",
                video_tail("videotestsrc is-live=true pattern=ball ! video/x-raw,width=320,height=240,framerate=30/1",
                    "", &paced(opts.fps, chains[0].0), &video_chain)),
            source_name: "test", encoder_name: chains[0].0,
        };
        const PIECE_NS: u64 = 20_000_000;
        let feed = move |el: &gst::Element| {
            let src = el.clone().downcast::<AppSrc>().unwrap();
            std::thread::spawn(move || {
                let mut pts = 0u64;
                loop {
                    let Some(now) = src.current_running_time().map(|t| t.nseconds()) else {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    };
                    if now < pts + PIECE_NS + behind_ns {
                        std::thread::sleep(Duration::from_nanos(pts + PIECE_NS + behind_ns - now));
                        continue;
                    }
                    let mut buffer = gst::Buffer::with_size(960 * 4).unwrap();
                    {
                        let b = buffer.get_mut().unwrap();
                        b.set_pts(gst::ClockTime::from_nseconds(pts));
                        b.set_duration(gst::ClockTime::from_nseconds(PIECE_NS));
                    }
                    if src.push_buffer(buffer).is_err() || pts > 20_000_000_000 {
                        break;
                    }
                    pts += PIECE_NS;
                }
            });
        };
        TEST_HOOK.with(|hook| *hook.borrow_mut() = Some(Box::new(feed)));
        let started = std::time::Instant::now();
        let result = run_attempt(&attempt, &opts, None, Arc::new(AtomicBool::new(false)));
        TEST_HOOK.with(|hook| *hook.borrow_mut() = None);
        let took = started.elapsed().as_secs_f64();
        assert!(matches!(result, AttemptResult::Finished), "recording did not finish");
        let (video_end, audio_end) = track_ends(&out);
        let _ = std::fs::remove_dir_all(&dir);
        Some((video_end, audio_end, took))
    }

    #[test]
    fn audio_read_behind_real_time_is_kept_to_the_stop() {
        // 2026-12-11, default VM: takes ended their audio 0.05-0.47 s before their video (ch-apps: 22.96 s of audio,
        // 23.43 s of video): the end-of-stream at the stop went ahead of what the pulse source still held.
        let Some((video_end, audio_end, took)) = record_with_audio_behind("behind", 500_000_000, false) else { return };
        assert!(video_end > 2.5, "the video covers {video_end} s of a 3 s recording");
        assert!((audio_end - video_end).abs() < 0.05,
            "the audio ends {:.3} s from the video ({audio_end:.3} vs {video_end:.3}): the 0.5 s it was behind was dropped at the stop",
            audio_end - video_end);
        assert!(took < 3.0 + 2.0, "the stop waited {took:.1} s");
    }

    #[test]
    fn audio_ends_where_a_late_video_ends() {
        // The audio is on time but the video's last pictures are still on their way to a busy encoder: the audio
        // holds at the stop until the video's end is known, instead of reading on until then (it ran 0.23 s past the
        // video that way on the default VM, 2026-12-11).
        let Some((video_end, audio_end, _)) = record_with_audio_behind("late-video", 0, true) else { return };
        assert!(video_end > 2.5, "the video covers {video_end} s of a 3 s recording");
        assert!((audio_end - video_end).abs() < 0.05,
            "the audio ends {:.3} s from the video ({audio_end:.3} vs {video_end:.3})", audio_end - video_end);
    }

    /// Where the video and the audio track of an MP4 end (s), read back through qtdemux.
    fn track_ends(path: &std::path::Path) -> (f64, f64) {
        (track_end(path, "video_0"), track_end(path, "audio_0"))
    }

    fn track_end(path: &std::path::Path, track: &str) -> f64 {
        let pipeline = gst::parse::launch(&format!(
            "filesrc location={} ! qtdemux name=d d.{track} ! fakesink name=out sync=false", path.display()))
            .unwrap().downcast::<gst::Pipeline>().unwrap();
        let end = Arc::new(AtomicU64::new(0));
        let e = end.clone();
        pipeline.by_name("out").unwrap().static_pad("sink").unwrap().add_probe(gst::PadProbeType::BUFFER, move |_, info| {
            if let Some(b) = info.buffer() {
                let t = b.pts().map(|t| t.nseconds()).unwrap_or(0) + b.duration().map(|d| d.nseconds()).unwrap_or(0);
                e.fetch_max(t, Ordering::Relaxed);
            }
            gst::PadProbeReturn::Ok
        });
        pipeline.set_state(gst::State::Playing).unwrap();
        let bus = pipeline.bus().unwrap();
        let _ = bus.timed_pop_filtered(gst::ClockTime::from_seconds(10), &[gst::MessageType::Eos, gst::MessageType::Error]);
        let _ = pipeline.set_state(gst::State::Null);
        end.load(Ordering::Relaxed) as f64 / 1e9
    }

    /// Duration and video frame count of an MP4, read back through qtdemux.
    fn probe_mp4(path: &std::path::Path) -> (f64, u64) {
        let pipeline = gst::parse::launch(&format!(
            "filesrc location={} ! qtdemux name=d d.video_0 ! fakesink name=out sync=false", path.display()))
            .unwrap().downcast::<gst::Pipeline>().unwrap();
        let frames = Arc::new(AtomicU64::new(0));
        let counter = frames.clone();
        pipeline.by_name("out").unwrap().static_pad("sink").unwrap().add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            counter.fetch_add(1, Ordering::Relaxed);
            gst::PadProbeReturn::Ok
        });
        pipeline.set_state(gst::State::Playing).unwrap();
        let bus = pipeline.bus().unwrap();
        let _ = bus.timed_pop_filtered(gst::ClockTime::from_seconds(10), &[gst::MessageType::Eos, gst::MessageType::Error]);
        let seconds = pipeline.query_duration::<gst::ClockTime>().map(|d| d.nseconds() as f64 / 1e9).unwrap_or(-1.0);
        let _ = pipeline.set_state(gst::State::Null);
        (seconds, frames.load(Ordering::Relaxed))
    }

    #[test]
    fn source_times_are_replaced_and_frames_paced() {
        gst::init().unwrap();
        let dir = std::env::temp_dir().join(format!("appmage-record-pace-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("p.mp4");
        let opts = RecordOptions {
            out: out.clone(), video: "none".into(), audio: vec![], cursor: "hidden".into(), fps: 30,
            bitrate_kbps: 2000, crop: None, crop_reference: None, source: "auto".into(),
            encoder: "software".into(), max_seconds: Some(2.0),
        };
        let chains = encode_chains(&opts);
        if chains.is_empty() {
            return;
        }
        // A sparse source (4 pictures a second) whose own times are wrong by a factor of 100,000, like the
        // compositor times upstream pipewiresrc kept.
        let attempt = Attempt {
            description: format!(
                "mp4mux name=mux reserved-max-duration=60000000000 reserved-moov-update-period=1000000000 ! filesink name=sink sync=false \
                 videotestsrc name=bad is-live=true pattern=ball ! video/x-raw,width=320,height=240,framerate=4/1 \
                 ! identity name=vsrc{} ! queue ! {} ! queue ! mux.", paced(opts.fps, chains[0].0), chains[0].1),
            source_name: "test", encoder_name: chains[0].0,
        };
        let pipeline_probe = |element: &gst::Element| {
            element.static_pad("src").unwrap().add_probe(gst::PadProbeType::BUFFER, |_, info| {
                if let Some(buffer) = info.buffer_mut() {
                    let buffer = buffer.make_mut();
                    if let Some(pts) = buffer.pts() {
                        buffer.set_pts(gst::ClockTime::from_nseconds(pts.nseconds().saturating_mul(100_000)));
                        buffer.set_dts(gst::ClockTime::NONE);
                    }
                }
                gst::PadProbeReturn::Ok
            });
        };
        TEST_HOOK.with(|hook| *hook.borrow_mut() = Some(Box::new(pipeline_probe)));
        let result = run_attempt(&attempt, &opts, None, Arc::new(AtomicBool::new(false)));
        TEST_HOOK.with(|hook| *hook.borrow_mut() = None);
        assert!(matches!(result, AttemptResult::Finished), "recording did not finish");
        let (seconds, frames) = probe_mp4(&out);
        assert!(seconds > 1.5 && seconds < 3.0, "duration {seconds} s for a 2 s recording");
        assert!(frames >= 45, "{frames} frames in 2 s at 30 fps (source gave 4 per second)");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
