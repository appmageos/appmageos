use std::os::unix::io::RawFd;
use async_trait::async_trait;
use gstreamer::prelude::*;
use tracing::{info, warn};

use crate::control::protocol::DisplayTarget;
use crate::input::protocol::InputMessage;
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::source::monitors;
use crate::source::portal::{self, PortalScreenCast};
use crate::source::input_socket::InputSocket;
use crate::source::traits::{SourceError, StreamSource};

pub struct ShadowSessionSource {
    id: String,
    wayland_display: String,
    pipewire_node: Option<u32>,
    pipewire_fd: Option<RawFd>,
    portal_session: Option<String>,
    dbus_conn: Option<gio::DBusConnection>,
    input: InputSocket,
    /// The monitor being captured. The pointer is bound to it.
    monitor: Option<monitors::Monitor>,
    monitor_watch: Option<tokio::sync::mpsc::Receiver<monitors::Change>>,
    audio_sink: Option<String>,
    pulse_server: Option<String>,
    capabilities: SourceCapabilities,
    volume_task: Option<tokio::task::JoinHandle<()>>,
    microphone_sink: Option<String>,
    microphone_modules: Vec<String>,
    microphone_bin: Option<glib::WeakRef<gstreamer::Bin>>,
    /// The relay's source, made the desktop's default only once a browser microphone is linked.
    microphone_source: Option<String>,
    /// The default source before the relay was selected, given back when the session stops.
    microphone_selection: std::sync::Arc<std::sync::Mutex<MicrophoneSelection>>,
}

/// Whether this session made its relay the desktop's default source, and what it replaced.
#[derive(Default)]
struct MicrophoneSelection {
    selected: bool,
    previous: Option<String>,
}

/// `pactl` with a time limit: for a sound server that is stuck it waits much longer than a viewer does.
fn pactl(server: Option<&str>) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("timeout");
    command.args(["2", "pactl"]);
    if let Some(server) = server {
        command.env("PULSE_SERVER", server);
    }
    command
}

impl ShadowSessionSource {
    pub fn new(id: String, wayland_display: String, pipewire_node: Option<u32>) -> Self {
        let pulse_server = Self::resolve_desktop_pulse_server();
        let audio_sink = Self::resolve_desktop_audio_source(pulse_server.as_deref());

        Self {
            input: InputSocket::new(&id),
            id,
            wayland_display,
            pipewire_node,
            pipewire_fd: None,
            portal_session: None,
            dbus_conn: None,
            monitor: None,
            monitor_watch: None,
            audio_sink,
            pulse_server,
            capabilities: SourceCapabilities::shadow_default(),
            volume_task: None,
            microphone_sink: None,
            microphone_modules: Vec::new(),
            microphone_bin: None,
            microphone_source: None,
            microphone_selection: Default::default(),
        }
    }

    /// A private desktop, signed in: this source captures it too.
    async fn is_private_desktop(&self) -> bool {
        let descriptor = tokio::fs::read(format!("/run/appmage/remote-sessions/{}/descriptor.json", self.id)).await;
        descriptor.ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .is_some_and(|d| d.get("mode").and_then(|v| v.as_str()) == Some("virtual"))
    }

    async fn create_remote_microphone(&mut self) {
        let safe_id: String = self.id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
        let sink = format!("appmage_remote_mic_{}", safe_id);
        let source = format!("{}_source", sink);
        // The modules live in the audio server, not in this process: a predecessor that was
        // killed leaves them loaded, and loading again made same-named duplicates (2026-12-04).
        self.unload_modules_named(&sink).await;
        let mut command = pactl(self.pulse_server.as_deref());
        let null_sink = command.args([
            "load-module", "module-null-sink", &format!("sink_name={sink}"),
            "sink_properties=device.description=AppMage_Remote_Microphone",
        ]).output().await;
        let Ok(null_sink) = null_sink else {
            warn!(sessionId = %self.id, "Could not invoke pactl to create remote microphone sink");
            return;
        };
        if !null_sink.status.success() {
            warn!(sessionId = %self.id, error = %String::from_utf8_lossy(&null_sink.stderr), "Could not create remote microphone sink");
            return;
        }
        self.microphone_modules.push(String::from_utf8_lossy(&null_sink.stdout).trim().to_string());

        let mut command = pactl(self.pulse_server.as_deref());
        let remap = command.args([
            "load-module", "module-remap-source", &format!("master={sink}.monitor"),
            &format!("source_name={source}"), "channels=1", "rate=48000",
            "source_properties=device.description=AppMage_Remote_Microphone",
        ]).output().await;
        match remap {
            Ok(output) if output.status.success() => {
                self.microphone_modules.push(String::from_utf8_lossy(&output.stdout).trim().to_string());
                // Not the default source yet: a viewer that sends no microphone would leave the
                // desktop (the wake word, voice, recorders) listening to this relay's silence.
                // `on_peer_created` selects it once the browser's microphone is linked.
                self.microphone_sink = Some(sink);
                self.microphone_source = Some(source.clone());
                info!(sessionId = %self.id, source = %source, "Remote microphone relay ready; selected when the browser sends a microphone");
            }
            Ok(output) => warn!(sessionId = %self.id, error = %String::from_utf8_lossy(&output.stderr), "Could not create remote microphone source"),
            Err(e) => warn!(sessionId = %self.id, error = %e, "Could not invoke pactl to create remote microphone source"),
        }
    }

    /// Unloads every audio-server module whose arguments name `name`, newest first (a remap
    /// source before the sink it reads from).
    async fn unload_modules_named(&self, name: &str) {
        let mut list = pactl(self.pulse_server.as_deref());
        let Ok(Ok(output)) = tokio::time::timeout(std::time::Duration::from_secs(5),
            list.args(["list", "short", "modules"]).output()).await else { return };
        let mut stale: Vec<u64> = stale_module_ids(&String::from_utf8_lossy(&output.stdout), name);
        stale.sort_unstable_by(|a, b| b.cmp(a));
        for id in stale {
            let mut unload = pactl(self.pulse_server.as_deref());
            if unload.args(["unload-module", &id.to_string()]).status().await.map(|s| s.success()).unwrap_or(false) {
                warn!(sessionId = %self.id, module = id, "Removed a leftover remote microphone module");
            }
        }
    }

    async fn remove_remote_microphone(&mut self) {
        let restore = {
            let mut selection = self.microphone_selection.lock().unwrap();
            let restore = if selection.selected { selection.previous.clone() } else { None };
            *selection = MicrophoneSelection::default();
            restore
        };
        if let Some(previous) = restore {
            let mut command = pactl(self.pulse_server.as_deref());
            if command.args(["set-default-source", &previous]).status().await.map(|s| s.success()).unwrap_or(false) {
                info!(sessionId = %self.id, source = %previous, "Desktop default microphone given back");
            }
        }
        self.microphone_source = None;
        for module in self.microphone_modules.drain(..).rev() {
            if module.is_empty() { continue; }
            let mut command = pactl(self.pulse_server.as_deref());
            let _ = command.args(["unload-module", &module]).status().await;
        }
        self.microphone_sink = None;
    }

    fn resolve_desktop_pulse_server() -> Option<String> {
        if let Ok(server) = std::env::var("PULSE_SERVER") {
            if !server.trim().is_empty() {
                return Some(server);
            }
        }
        if let Ok(runtime_dir) = std::env::var("XDG_RUNTIME_DIR") {
            let socket = std::path::Path::new(&runtime_dir).join("pulse/native");
            if socket.exists() {
                return Some(format!("unix:{}", socket.display()));
            }
        }
        // Fallback for system scope: check active user (UID 1000)
        let default_socket = std::path::Path::new("/run/user/1000/pulse/native");
        if default_socket.exists() {
            return Some(format!("unix:{}", default_socket.display()));
        }
        None
    }

    fn resolve_desktop_audio_source(pulse_server: Option<&str>) -> Option<String> {
        // Off tokio on purpose: the pipeline is described in a synchronous step.
        let output = pactl(pulse_server).into_std().arg("get-default-sink").output().ok()?;

        if !output.status.success() {
            return None;
        }

        let sink = String::from_utf8(output.stdout).ok()?.trim().to_string();
        if sink.is_empty() || sink.contains(['"', '\\', '\n', '\r']) {
            return None;
        }

        Some(format!("{}.monitor", sink))
    }
}

impl Drop for ShadowSessionSource {
    fn drop(&mut self) {
        if let Some(task) = self.volume_task.take() { task.abort(); }
    }
}

#[async_trait]
impl StreamSource for ShadowSessionSource {
    fn id(&self) -> &str {
        &self.id
    }

    fn source_type(&self) -> &str {
        "shadow"
    }

    fn clipboard_env(&self) -> Option<crate::clipboard::ClipboardEnv> {
        if !self.capabilities.clipboard {
            return None;
        }
        // A console (shadow) session's descriptor may leave the display empty (portal capture);
        // the clipboard is then the one of the desktop this daemon runs in.
        crate::clipboard::resolve_display(&self.wayland_display)
            .map(|wayland_display| crate::clipboard::ClipboardEnv { wayland_display })
    }

    async fn takes_gestures(&self) -> bool {
        match crate::clipboard::resolve_display(&self.wayland_display) {
            Some(display) => crate::input::wayfire::takes_gestures(&display).await,
            None => false,
        }
    }

    fn capabilities(&self) -> SourceCapabilities {
        self.capabilities.clone()
    }

    async fn start(&mut self, _bridge: &GlibBridge) -> Result<(), SourceError> {
        info!(
            sessionId = %self.id,
            waylandDisplay = %self.wayland_display,
            "Starting ShadowSessionSource: acquiring portal screencast"
        );

        if let Some(display) = crate::clipboard::resolve_display(&self.wayland_display) {
            monitors::wake(&display).await;
        }

        // Acquire ScreenCast portal stream on a dedicated blocking task
        let (monitor, stream) = tokio::task::spawn_blocking(move || {
            let (types, cursor) = shadow_capture_request();
            let monitor = monitors::main_monitor(&monitors::connected(), monitors::chosen_main().as_deref()).cloned();
            if let Some(monitor) = &monitor {
                if let Err(error) = portal::queue_capture_target(&serde_json::json!({ "type": "output", "name": monitor.name })) {
                    warn!(monitor = %monitor.name, error = %error, "Could not ask for the main monitor by name");
                }
            }
            (monitor, PortalScreenCast::create_stream_with(types, cursor))
        })
            .await
            .map_err(|e| SourceError::InitFailed(format!("ScreenCast task join error: {}", e)))?;
        let stream = stream.map_err(|e| SourceError::InitFailed(format!("ScreenCast portal acquisition failed: {}", e)))?;

        info!(
            sessionId = %self.id,
            monitor = ?monitor.as_ref().map(|m| m.name.as_str()),
            portalSession = %stream.session_handle,
            pipewireFd = stream.pipewire_fd,
            pipewireNode = stream.pipewire_node,
            "ScreenCast portal acquired successfully"
        );

        // A private desktop has one virtual screen, which this session resizes itself.
        if !self.is_private_desktop().await {
            self.monitor_watch = monitor.as_ref().map(|monitor| monitors::watch(monitor.name.clone()));
        }
        // The broker reads this first, so no position of the picture lands on another monitor.
        self.input.first = monitor.as_ref().map(|monitor| serde_json::json!({ "type": "pointer-output", "name": monitor.name }).to_string());
        self.monitor = monitor;
        self.portal_session = Some(stream.session_handle);
        self.pipewire_fd = Some(stream.pipewire_fd);
        self.pipewire_node = Some(stream.pipewire_node);
        self.dbus_conn = Some(stream.dbus_conn);
        self.audio_sink = Self::resolve_desktop_audio_source(self.pulse_server.as_deref());
        self.create_remote_microphone().await;

        Ok(())
    }

    async fn stop(&mut self) -> Result<(), SourceError> {
        info!(sessionId = %self.id, "Stopping ShadowSessionSource");

        if let Some(session_handle) = self.portal_session.take() {
            let _ = PortalScreenCast::close_session(&session_handle);
        }

        if let Some(fd) = self.pipewire_fd.take() {
            let _ = nix::unistd::close(fd);
        }

        if let Some(task) = self.volume_task.take() { task.abort(); }
        self.remove_remote_microphone().await;
        self.dbus_conn = None;
        self.input.close();
        Ok(())
    }

    async fn apply_display_target(&mut self, target: &DisplayTarget) -> Result<(), SourceError> {
        // Authenticated private desktops use this capture source too. Resize
        // their compositor before the encoder computes its source geometry.
        if self.is_private_desktop().await {
            let (width, height) = crate::source::geometry::fit_display_target(target, None);
            let mut query = tokio::process::Command::new("wlr-randr");
            query.arg("--json").env("WAYLAND_DISPLAY", &self.wayland_display).kill_on_drop(true);
            let output = tokio::time::timeout(std::time::Duration::from_secs(3), query.output()).await
                .map_err(|e| SourceError::Gstreamer(e.to_string()))?
                .map_err(|e| SourceError::Gstreamer(e.to_string()))?;
            let doc: serde_json::Value = serde_json::from_slice(&output.stdout)
                .map_err(|e| SourceError::Gstreamer(e.to_string()))?;
            let outputs = doc.as_array().or_else(|| doc.get("outputs").and_then(|v| v.as_array()));
            if let Some(output) = outputs.and_then(|items| items.iter().find(|o|
                o.get("name").and_then(|v| v.as_str()).map(|n| n.starts_with("HEADLESS-")).unwrap_or(false))) {
                let name = output["name"].as_str().unwrap();
                let mut resize = tokio::process::Command::new("wlr-randr");
                resize.args(["--output", name, "--custom-mode", &format!("{width}x{height}")])
                    .env("WAYLAND_DISPLAY", &self.wayland_display).kill_on_drop(true);
                let result = tokio::time::timeout(std::time::Duration::from_secs(3), resize.output()).await
                    .map_err(|e| SourceError::Gstreamer(e.to_string()))?
                    .map_err(|e| SourceError::Gstreamer(e.to_string()))?;
                if !result.status.success() {
                    return Err(SourceError::Gstreamer(String::from_utf8_lossy(&result.stderr).into_owned()));
                }
            }
        }
        info!(
            sessionId = %self.id,
            width = target.width,
            height = target.height,
            dpr = target.dpr,
            "Shadow session scaling target updated"
        );
        Ok(())
    }

    fn picture_size(&self) -> Option<(i32, i32)> {
        crate::source::geometry::picture_size(self.monitor.as_ref().map(|monitor| monitor.name.as_str()))
    }

    fn monitor(&self) -> Option<String> {
        self.monitor.as_ref().map(|monitor| monitor.name.clone())
    }

    fn captured_display(&self) -> Option<String> {
        crate::clipboard::resolve_display(&self.wayland_display)
    }

    fn take_monitor_watch(&mut self) -> Option<tokio::sync::mpsc::Receiver<monitors::Change>> {
        self.monitor_watch.take()
    }

    async fn handle_input(&mut self, event: &InputMessage) -> Result<(), SourceError> {
        if let Ok(json) = serde_json::to_string(event) {
            self.handle_raw_input(&json).await?;
        }
        Ok(())
    }

    async fn handle_raw_input(&mut self, text: &str) -> Result<(), SourceError> {
        self.input.send(text).await;
        Ok(())
    }

    fn on_pipeline_created(&mut self, pipeline: &gstreamer::Pipeline) -> Result<(), SourceError> {
        if let Some(task) = self.volume_task.take() { task.abort(); }
        let volume = pipeline.by_name("remotevolume")
            .ok_or_else(|| SourceError::Gstreamer("Missing remote audio volume element".into()))?;
        let sink = self.audio_sink.as_deref()
            .and_then(|s| s.strip_suffix(".monitor"))
            .unwrap_or("@DEFAULT_SINK@");
        self.volume_task = Some(super::audio_volume::watch(volume, self.pulse_server.clone(), sink.to_string()));

        if let Some(ref microphone_sink) = self.microphone_sink {
            let server = self.pulse_server.as_ref().map(|s| format!("server=\"{s}\" ")).unwrap_or_default();
            let description = format!(
                "queue max-size-buffers=5 leaky=downstream ! rtpopusdepay ! opusdec ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=1 ! pulsesink {server} device=\"{microphone_sink}\" client-name=appmage-remote-mic sync=false async=false"
            );
            let microphone = gstreamer::parse::bin_from_description(&description, true)
                .map_err(|e| SourceError::Gstreamer(e.to_string()))?;
            pipeline.add(&microphone).map_err(|e| SourceError::Gstreamer(e.to_string()))?;
            self.microphone_bin = Some(microphone.downgrade());
            microphone.sync_state_with_parent().map_err(|e| SourceError::Gstreamer(e.to_string()))?;
        }
        Ok(())
    }

    fn on_peer_created(&mut self, webrtc: &gstreamer::Element) -> Result<(), SourceError> {
        let Some(microphone_weak) = self.microphone_bin.clone() else { return Ok(()) };
        let on_linked: std::sync::Arc<dyn Fn() + Send + Sync> = match self.microphone_source.clone() {
            Some(source) => {
                let selection = self.microphone_selection.clone();
                let server = self.pulse_server.clone();
                let id = self.id.clone();
                std::sync::Arc::new(move || {
                    let (selection, server, id, source) = (selection.clone(), server.clone(), id.clone(), source.clone());
                    // pactl off the streaming thread that links the pad.
                    std::thread::spawn(move || select_remote_microphone(&selection, server.as_deref(), &id, &source));
                })
            }
            None => std::sync::Arc::new(|| {}),
        };
        crate::webrtc::transport::link_incoming_microphone_then(webrtc, microphone_weak, self.id.clone(), on_linked);
        Ok(())
    }

    fn build_pipeline_desc(&mut self, _session_id: &str, target: &DisplayTarget) -> Result<String, SourceError> {
        let fd = self.pipewire_fd.ok_or_else(|| {
            SourceError::InitFailed("Cannot build pipeline without acquired portal pipewire_fd".to_string())
        })?;
        let node = self.pipewire_node.ok_or_else(|| {
            SourceError::InitFailed("Cannot build pipeline without acquired portal pipewire_node".to_string())
        })?;

        let source_size = self.picture_size();
        let upright = monitors::upright_filter(self.monitor.as_ref().map(|monitor| monitor.transform.as_str()).unwrap_or("normal"));
        let (width, height) = crate::source::geometry::fit_display_target(target, source_size);
        let fps = 30u32;
        let bitrate = ((width as f64) * (height as f64) * (fps as f64) * 0.085) as i32;
        let bitrate = bitrate.clamp(800_000, 16_000_000);

        let audio_device = self.audio_sink.as_deref().unwrap_or("@DEFAULT_SINK@.monitor");
        let server_attr = if let Some(ref s) = self.pulse_server {
            format!("server=\"{}\"", s)
        } else {
            "".to_string()
        };

        let audio_part = format!(
            r#"
            pulsesrc {server_attr} device="{device}" do-timestamp=true
              ! audioconvert ! audioresample
              ! volume name=remotevolume mute=false
              ! opusenc audio-type=restricted-lowdelay bitrate=64000
              ! rtpopuspay name=audiopay
              ! queue max-size-buffers=5 leaky=downstream
              ! application/x-rtp,media=audio,encoding-name=OPUS,clock-rate=48000
              ! webrtc.
            "#,
            server_attr = server_attr,
            device = audio_device
        );

        let selected_enc = crate::source::encoder::select_video_encoder(bitrate.max(100_000) as u64, fps);
        let preprocessing = if selected_enc.uses_va_postprocessing() {
            String::new()
        } else {
            format!("! videoscale name=videoscale0 add-borders=false ! capsfilter name=videocaps caps-change-mode=delayed caps=video/x-raw,framerate={fps}/1,width={width},height={height},pixel-aspect-ratio=1/1")
        };
        let enc_pipeline = selected_enc.pipeline_str.replace(
            "caps=video/x-raw(memory:VAMemory),format=NV12",
            &format!("caps=video/x-raw(memory:VAMemory),format=NV12,width={width},height={height},pixel-aspect-ratio=1/1"),
        );
        let encoding_name = selected_enc.encoding_name;
        let payload_type = selected_enc.rtp_payload_type;

        let pipeline_desc = format!(
            r#"
            webrtcbin name=webrtc bundle-policy=max-bundle
            appmagepipewiresrc name=videosrc fd={fd} node-id={node} do-timestamp=true
              ! queue name=videoqueue max-size-buffers=2 leaky=downstream
              ! videorate name=videorate0 drop-only=true
              ! video/x-raw,framerate={fps}/1
              {upright}
              {preprocessing}
              ! queue max-size-buffers=2 leaky=downstream
              {enc_pipeline}
              ! queue name=videowebrtcqueue max-size-buffers=0 max-size-bytes=0 max-size-time=100000000
              ! capsfilter name=videortpcaps caps=application/x-rtp,media=video,encoding-name={encoding_name},payload={payload_type},clock-rate=90000
              ! webrtc.
            {audio_part}
            "#,
            fd = fd,
            upright = upright,
            node = node,
            fps = fps,
            enc_pipeline = enc_pipeline,
            encoding_name = encoding_name,
            payload_type = payload_type,
            audio_part = audio_part
        );

        Ok(pipeline_desc)
    }
}

/// Module ids in `pactl list short modules` output whose arguments mention `name` exactly
/// (`sink_name=<name>`, `master=<name>.monitor`, `source_name=<name>_source`).
/// Makes the relay the desktop's default source (the browser's microphone is now linked),
/// remembering the source it replaces so the session's end gives it back.
fn select_remote_microphone(selection: &std::sync::Mutex<MicrophoneSelection>, server: Option<&str>, id: &str, source: &str) {
    let pactl = || pactl(server).into_std();
    let current = pactl().arg("get-default-source").output().ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let mut state = selection.lock().unwrap();
    if !state.selected { state.previous = previous_default_source(current.as_deref(), source); }
    if pactl().args(["set-default-source", source]).status().map(|s| s.success()).unwrap_or(false) {
        state.selected = true;
        info!(sessionId = %id, source = %source, "Browser microphone selected as the desktop's default source");
    } else {
        warn!(sessionId = %id, source = %source, "Browser microphone could not be selected as the default source");
    }
}

/// The default source to give back when the session ends: the one before this relay, unless it
/// was a remote relay itself (that one goes away with its own session).
fn previous_default_source(current: Option<&str>, relay: &str) -> Option<String> {
    current.filter(|c| !c.is_empty() && *c != relay && !c.starts_with("appmage_remote_mic_")).map(str::to_string)
}

fn stale_module_ids(listing: &str, name: &str) -> Vec<u64> {
    listing.lines().filter_map(|line| {
        let mut cols = line.split('\t');
        let id = cols.next()?.trim().parse::<u64>().ok()?;
        let args = cols.nth(1).unwrap_or("");
        let names_it = args.split_whitespace().any(|arg| {
            let value = arg.split_once('=').map(|(_, v)| v).unwrap_or("");
            value == name || value == format!("{name}.monitor") || value == format!("{name}_source")
        });
        names_it.then_some(id)
    }).collect()
}

/// What a desktop (shadow) capture asks the ScreenCast portal for: the whole monitor and
/// the cursor painted into the frames. Hidden mode relied on software cursors drawing the
/// pointer anyway; on physical GPUs the compositor uses a hardware cursor plane
/// (`appmage-compositor-prepare`, capture-backend.md "Cursor"), so a hidden-mode remote
/// desktop had no cursor at all (seen on a test laptop, 2026-12-15). Embedded mode makes wlroots lock
/// software cursors for the capture (`ext_image_capture_source_v1/output.c`
/// `wlr_output_lock_software_cursors`), so the remote viewer sees the real pointer and its
/// shape (resize, text, busy) whatever cursor mode the machine runs.
fn shadow_capture_request() -> (u32, u32) {
    (portal::SOURCE_MONITOR, portal::CURSOR_EMBEDDED)
}

#[cfg(test)]
mod capture_request_tests {
    use super::{portal, shadow_capture_request};

    #[test]
    fn a_remote_desktop_paints_the_cursor_into_its_frames() {
        assert_eq!(shadow_capture_request(), (portal::SOURCE_MONITOR, portal::CURSOR_EMBEDDED));
    }
}

#[cfg(test)]
mod stale_module_tests {
    use super::{previous_default_source, stale_module_ids};

    #[test]
    fn gives_back_the_local_microphone_never_a_relay() {
        let relay = "appmage_remote_mic_a_source";
        assert_eq!(previous_default_source(Some("alsa_input.pci-0000_00_01.0.analog-stereo"), relay).as_deref(), Some("alsa_input.pci-0000_00_01.0.analog-stereo"));
        assert_eq!(previous_default_source(Some(relay), relay), None);
        assert_eq!(previous_default_source(Some("appmage_remote_mic_b_source"), relay), None);
        assert_eq!(previous_default_source(None, relay), None);
    }

    #[test]
    fn finds_this_sessions_leftovers_only() {
        let listing = "536870916\tmodule-null-sink\tsink_name=appmage_remote_mic_a sink_properties=device.description=AppMage_Remote_Microphone\t\n\
536870917\tmodule-remap-source\tmaster=appmage_remote_mic_a.monitor source_name=appmage_remote_mic_a_source channels=1\t\n\
536870918\tmodule-null-sink\tsink_name=appmage_remote_mic_ab\t\n\
12\tmodule-echo-cancel\tsource_name=echo-cancel-source\t\n";
        assert_eq!(stale_module_ids(listing, "appmage_remote_mic_a"), vec![536870916, 536870917]);
    }
}

/// The relay and the desktop's default microphone, with `pactl` replaced by a script that
/// records its calls: starting a session must not select the relay (a viewer without a
/// microphone left the wake word and voice deaf, 2026-12-08); the browser's microphone does,
/// and the session's end gives the local microphone back.
#[cfg(test)]
mod default_microphone_tests {
    use super::{select_remote_microphone, ShadowSessionSource};
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn the_relay_is_selected_only_for_a_browser_microphone_and_given_back() {
        let dir = std::env::temp_dir().join(format!("streamd-pactl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("calls");
        let script = dir.join("pactl");
        std::fs::write(&script, format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$1\" in\n  load-module) echo 42 ;;\n  get-default-source) echo alsa_input.local ;;\n  get-default-sink) echo alsa_output.local ;;\nesac\nexit 0\n",
            log.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("PATH", format!("{}:{}", dir.display(), std::env::var("PATH").unwrap_or_default()));
        std::env::set_var("PULSE_SERVER", "unix:/nonexistent");
        let calls = || std::fs::read_to_string(&log).unwrap_or_default();

        let mut source = ShadowSessionSource::new("s1".into(), "wayland-1".into(), None);
        source.create_remote_microphone().await;
        assert!(source.microphone_sink.is_some(), "the relay exists for the browser's microphone");
        assert!(!calls().contains("set-default-source"), "starting a session leaves the default microphone alone: {}", calls());

        let relay = source.microphone_source.clone().unwrap();
        select_remote_microphone(&source.microphone_selection, None, "s1", &relay);
        assert!(calls().contains(&format!("set-default-source {relay}")), "a browser microphone selects the relay");

        source.remove_remote_microphone().await;
        let after = calls();
        let given_back = after.rfind("set-default-source alsa_input.local").expect("the local microphone is given back");
        assert!(given_back < after.rfind("unload-module").unwrap(), "given back before the relay goes away");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
