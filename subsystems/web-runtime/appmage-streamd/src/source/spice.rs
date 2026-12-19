use std::collections::HashSet;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use async_trait::async_trait;
use glib::prelude::*;
use gstreamer::prelude::*;
use tracing::{debug, error, info};

use crate::control::protocol::DisplayTarget;
use crate::input::protocol::InputMessage;
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::source::spice_ffi;
use crate::source::traits::{SourceError, StreamSource};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SafePtr(pub *mut c_void);

unsafe impl Send for SafePtr {}
unsafe impl Sync for SafePtr {}

impl SafePtr {
    pub fn null() -> Self {
        Self(std::ptr::null_mut())
    }
    pub fn is_null(&self) -> bool {
        self.0.is_null()
    }
    pub fn as_ptr(&self) -> *mut c_void {
        self.0
    }
}

pub struct SpiceVmSource {
    id: String,
    socket_path: String,
    capabilities: SourceCapabilities,
    bridge: Option<GlibBridge>,
    session_ptr: Arc<Mutex<Option<SafePtr>>>,
    display_chan: Arc<Mutex<Option<SafePtr>>>,
    inputs_chan: Arc<Mutex<Option<SafePtr>>>,
    main_chan: Arc<Mutex<Option<SafePtr>>>,
    playback_chan: Arc<Mutex<Option<SafePtr>>>,
    record_chan: Arc<Mutex<Option<SafePtr>>>,
    record_format: Arc<Mutex<Option<(i32, i32)>>>,
    microphone_caps: Arc<Mutex<Option<gstreamer::Element>>>,
    playback_format: Arc<Mutex<(i32, i32)>>,
    appsrc: Arc<Mutex<Option<gstreamer_app::AppSrc>>>,
    audio_appsrc: Arc<Mutex<Option<gstreamer_app::AppSrc>>>,
    primary_info: Arc<Mutex<(i32, i32, i32)>>, // (width, height, stride)
    running: Arc<AtomicBool>,
    frame_dirty: Arc<AtomicBool>,
    playback_packets: Arc<AtomicU64>,
    playback_bytes: Arc<AtomicU64>,
    microphone_packets: Arc<AtomicU64>,
    microphone_bytes: Arc<AtomicU64>,
    frame_task: Option<tokio::task::JoinHandle<()>>,
    pressed_mouse_buttons: Arc<Mutex<HashSet<i32>>>,
    current_target: Arc<Mutex<DisplayTarget>>,
    microphone_bin: Option<glib::WeakRef<gstreamer::Bin>>,
}

impl SpiceVmSource {
    pub fn new(id: String, socket_path: String) -> Self {
        Self {
            id,
            socket_path,
            capabilities: SourceCapabilities::spice_default(),
            bridge: None,
            session_ptr: Arc::new(Mutex::new(None)),
            display_chan: Arc::new(Mutex::new(None)),
            inputs_chan: Arc::new(Mutex::new(None)),
            main_chan: Arc::new(Mutex::new(None)),
            playback_chan: Arc::new(Mutex::new(None)),
            record_chan: Arc::new(Mutex::new(None)),
            record_format: Arc::new(Mutex::new(None)),
            microphone_caps: Arc::new(Mutex::new(None)),
            playback_format: Arc::new(Mutex::new((48000, 2))),
            appsrc: Arc::new(Mutex::new(None)),
            audio_appsrc: Arc::new(Mutex::new(None)),
            primary_info: Arc::new(Mutex::new((1280, 800, 1280 * 4))),
            running: Arc::new(AtomicBool::new(false)),
            frame_dirty: Arc::new(AtomicBool::new(true)),
            playback_packets: Arc::new(AtomicU64::new(0)),
            playback_bytes: Arc::new(AtomicU64::new(0)),
            microphone_packets: Arc::new(AtomicU64::new(0)),
            microphone_bytes: Arc::new(AtomicU64::new(0)),
            frame_task: None,
            pressed_mouse_buttons: Arc::new(Mutex::new(HashSet::new())),
            current_target: Arc::new(Mutex::new(DisplayTarget {
                width: 1280,
                height: 800,
                dpr: 1.0,
            })),
            microphone_bin: None,
        }
    }

    fn calculate_button_mask(pressed: &HashSet<i32>) -> i32 {
        let mut mask = 0;
        for btn in pressed {
            mask |= 1 << (btn - 1);
        }
        mask
    }

    fn take_matching_channel(slot: &Mutex<Option<SafePtr>>, pointer: *mut c_void) -> Option<SafePtr> {
        let mut current = slot.lock().unwrap();
        if current.map(|channel| channel.as_ptr()) == Some(pointer) {
            current.take()
        } else {
            None
        }
    }

    fn should_reconnect(running: bool, ever_connected: bool, connected: bool) -> bool {
        running && ever_connected && !connected
    }
}

#[async_trait]
impl StreamSource for SpiceVmSource {
    fn id(&self) -> &str {
        &self.id
    }

    fn source_type(&self) -> &str {
        "spice"
    }

    fn capabilities(&self) -> SourceCapabilities {
        self.capabilities.clone()
    }

    async fn start(&mut self, bridge: &GlibBridge) -> Result<(), SourceError> {
        info!(
            sessionId = %self.id,
            socketPath = %self.socket_path,
            "Starting native SpiceVmSource connecting directly to QEMU SPICE socket"
        );

        self.bridge = Some(bridge.clone());
        self.running.store(true, Ordering::SeqCst);

        let socket_path = self.socket_path.clone();
        let session_id = self.id.clone();
        let session_slot = self.session_ptr.clone();
        let display_slot = self.display_chan.clone();
        let inputs_slot = self.inputs_chan.clone();
        let main_slot = self.main_chan.clone();
        let playback_slot = self.playback_chan.clone();
        let record_slot = self.record_chan.clone();
        let record_format = self.record_format.clone();
        let microphone_caps = self.microphone_caps.clone();
        let playback_format = self.playback_format.clone();
        let primary_info = self.primary_info.clone();
        let frame_dirty = self.frame_dirty.clone();
        let appsrc_slot = self.appsrc.clone();
        let audio_appsrc_slot = self.audio_appsrc.clone();
        let playback_packets = self.playback_packets.clone();
        let playback_bytes = self.playback_bytes.clone();
        let bridge_ref = bridge.clone();
        let running_ref = self.running.clone();

        bridge.run_on_glib(move || -> Result<(), SourceError> {
            let raw_session = unsafe { spice_ffi::spice_session_new() };
            if raw_session.is_null() {
                return Err(SourceError::InitFailed("spice_session_new returned NULL".to_string()));
            }

            let session: glib::Object = unsafe { glib::translate::from_glib_none(raw_session as *mut _) };
            session.set_property("unix-path", &socket_path);

            let s_id = session_id.clone();
            let d_slot = display_slot.clone();
            let i_slot = inputs_slot.clone();
            let m_slot = main_slot.clone();
            let pb_slot = playback_slot.clone();
            let p_info = primary_info.clone();
            let a_slot = appsrc_slot.clone();
            let dirty = frame_dirty.clone();
            let a_audio_slot = audio_appsrc_slot.clone();
            let playback_data_seen = Arc::new(AtomicBool::new(false));
            let main_connected = Arc::new(AtomicBool::new(false));
            let main_ever_connected = Arc::new(AtomicBool::new(false));
            let channel_main_connected = main_connected.clone();
            let channel_main_ever_connected = main_ever_connected.clone();
            let destroy_record_slot = record_slot.clone();
            let destroy_record_format = record_format.clone();

            session.connect("channel-new", false, move |args| {
                let chan = match args[1].get::<glib::Object>() {
                    Ok(c) => c,
                    Err(e) => {
                        error!("Failed to extract channel object: {}", e);
                        return None;
                    }
                };

                let type_name = chan.type_().name().to_string();
                let chan_ptr = chan.as_ptr() as *mut c_void;
                let channel_id = chan.property::<i32>("channel-id");
                info!(sessionId = %s_id, channel = %type_name, channelId = channel_id, "Discovered SPICE channel");

                if type_name == "SpiceDisplayChannel" {
                    unsafe { spice_ffi::g_object_ref(chan_ptr); }
                    *d_slot.lock().unwrap() = Some(SafePtr(chan_ptr));

                    let p_info_c = p_info.clone();
                    let a_slot_c = a_slot.clone();
                    let s_id_c = s_id.clone();

                    chan.connect("display-primary-create", false, move |create_args| {
                        let format = create_args[1].get::<i32>().unwrap_or(32);
                        let width = create_args[2].get::<i32>().unwrap_or(1280);
                        let height = create_args[3].get::<i32>().unwrap_or(800);
                        let stride = create_args[4].get::<i32>().unwrap_or(width * 4);

                        info!(
                            sessionId = %s_id_c,
                            format = format,
                            width = width,
                            height = height,
                            stride = stride,
                            "SPICE display-primary-create: updating geometry and caps"
                        );

                        *p_info_c.lock().unwrap() = (width, height, stride);

                        if let Some(appsrc) = a_slot_c.lock().unwrap().as_ref() {
                            let caps = gstreamer::Caps::builder("video/x-raw")
                                .field("format", "BGRx")
                                .field("width", width)
                                .field("height", height)
                                .field("framerate", gstreamer::Fraction::new(30, 1))
                                .build();
                            appsrc.set_caps(Some(&caps));
                        }
                        None
                    });

                    let dirty = dirty.clone();
                    chan.connect("display-invalidate", false, move |_| {
                        dirty.store(true, Ordering::Release);
                        None
                    });

                    let s_id_destroy = s_id.clone();
                    chan.connect("display-primary-destroy", false, move |_| {
                        debug!(sessionId = %s_id_destroy, "SPICE display-primary-destroy: primary surface destroyed");
                        None
                    });

                    let ret = unsafe { spice_ffi::spice_channel_connect(chan_ptr) };
                    debug!(sessionId = %s_id, channel = %type_name, ret, "Connected SpiceDisplayChannel");

                    // If primary surface is already created, fetch dimensions immediately
                    let mut primary = spice_ffi::SpiceDisplayPrimary::default();
                    let ok = unsafe { spice_ffi::spice_display_channel_get_primary(chan_ptr, 0, &mut primary) };
                    if ok != 0 && primary.width > 0 && primary.height > 0 {
                        info!(
                            sessionId = %s_id,
                            width = primary.width,
                            height = primary.height,
                            stride = primary.stride,
                            "SPICE display primary surface already available on connect"
                        );
                        *p_info.lock().unwrap() = (primary.width, primary.height, primary.stride);
                        if let Some(appsrc) = a_slot.lock().unwrap().as_ref() {
                            let caps = gstreamer::Caps::builder("video/x-raw")
                                .field("format", "BGRx")
                                .field("width", primary.width)
                                .field("height", primary.height)
                                .field("framerate", gstreamer::Fraction::new(30, 1))
                                .build();
                            appsrc.set_caps(Some(&caps));
                        }
                    }
                } else if type_name == "SpicePlaybackChannel" {
                    if pb_slot.lock().unwrap().is_some() {
                        tracing::warn!(sessionId = %s_id, channelId = channel_id, "Ignoring duplicate SPICE playback channel");
                        return None;
                    }
                    unsafe { spice_ffi::g_object_ref(chan_ptr); }
                    *pb_slot.lock().unwrap() = Some(SafePtr(chan_ptr));
                    let a_audio_slot_c = a_audio_slot.clone();
                    let format_slot = playback_format.clone();
                    let audio_slot = a_audio_slot.clone();
                    let playback_session = s_id.clone();
                    chan.connect("playback-start", false, move |args| {
                        let format = args[1].get::<i32>().unwrap_or(0);
                        let channels = args[2].get::<i32>().unwrap_or(2);
                        let rate = args[3].get::<i32>().unwrap_or(48000);
                        info!(sessionId = %playback_session, format, channels, rate, "SPICE guest playback started");
                        if rate > 0 && channels > 0 {
                            *format_slot.lock().unwrap() = (rate, channels);
                            if let Some(src) = audio_slot.lock().unwrap().as_ref() {
                                src.set_caps(Some(&pcm_caps(rate, channels)));
                            }
                        }
                        None
                    });

                    let playback_seen = playback_data_seen.clone();
                    let playback_session = s_id.clone();
                    let playback_packet_counter = playback_packets.clone();
                    let playback_byte_counter = playback_bytes.clone();
                    chan.connect("playback-data", false, move |args| {
                        let data_ptr = unsafe {
                            use glib::translate::ToGlibPtr;
                            let raw_val = args[1].to_glib_none().0;
                            glib::gobject_ffi::g_value_get_pointer(raw_val) as *const u8
                        };
                        let size = args[2].get::<i32>().unwrap_or(0);
                        if !data_ptr.is_null() && size > 0 {
                            playback_packet_counter.fetch_add(1, Ordering::Relaxed);
                            playback_byte_counter.fetch_add(size as u64, Ordering::Relaxed);
                            if let Some(ref appsrc) = *a_audio_slot_c.lock().unwrap() {
                                let slice = unsafe { std::slice::from_raw_parts(data_ptr, size as usize) };
                                let buffer = gstreamer::Buffer::from_slice(Vec::from(slice));
                                let result = appsrc.push_buffer(buffer);
                                if !playback_seen.swap(true, Ordering::Relaxed) {
                                    info!(sessionId = %playback_session, bytes = size, pushResult = ?result,
                                        "Received first SPICE guest audio packet and submitted it to WebRTC");
                                }
                            }
                        }
                        None
                    });

                    let ret = unsafe { spice_ffi::spice_channel_connect(chan_ptr) };
                    debug!(sessionId = %s_id, channel = %type_name, ret, "Connected SpicePlaybackChannel");
                } else if type_name == "SpiceRecordChannel" {
                    if record_slot.lock().unwrap().is_some() {
                        tracing::warn!(sessionId = %s_id, channelId = channel_id, "Ignoring duplicate SPICE record channel");
                        return None;
                    }
                    unsafe { spice_ffi::g_object_ref(chan_ptr); }
                    *record_slot.lock().unwrap() = Some(SafePtr(chan_ptr));
                    let format_slot = record_format.clone();
                    let caps_slot = microphone_caps.clone();
                    let record_session = s_id.clone();
                    chan.connect("record-start", false, move |args| {
                        let channels = args[2].get::<i32>().unwrap_or(0);
                        let rate = args[3].get::<i32>().unwrap_or(0);
                        info!(sessionId = %record_session, channels, rate, "SPICE guest microphone recording started");
                        if rate > 0 && channels > 0 {
                            *format_slot.lock().unwrap() = Some((rate, channels));
                            if let Some(filter) = caps_slot.lock().unwrap().as_ref() {
                                filter.set_property("caps", pcm_caps(rate, channels));
                            }
                        }
                        None
                    });
                    let format_slot = record_format.clone();
                    chan.connect("record-stop", false, move |_| {
                        *format_slot.lock().unwrap() = None;
                        None
                    });
                    unsafe { spice_ffi::spice_channel_connect(chan_ptr); }
                } else if type_name == "SpiceInputsChannel" {
                    unsafe { spice_ffi::g_object_ref(chan_ptr); }
                    let i_slot_c = i_slot.clone();
                    let s_id_c = s_id.clone();
                    let chan_safe = SafePtr(chan_ptr);

                    chan.connect("channel-event", false, move |event_args| {
                        use glib::translate::ToGlibPtr;
                        let event = unsafe {
                            let raw_val = event_args[1].to_glib_none().0;
                            glib::gobject_ffi::g_value_get_enum(raw_val)
                        };
                        if event == 10 { // SPICE_CHANNEL_OPENED
                            *i_slot_c.lock().unwrap() = Some(chan_safe);
                            info!(sessionId = %s_id_c, "SpiceInputsChannel opened and ready for input");
                        } else if event == 12 || event >= 20 {
                            *i_slot_c.lock().unwrap() = None;
                            info!(sessionId = %s_id_c, event = event, "SpiceInputsChannel closed or error");
                        }
                        None
                    });

                    let ret = unsafe { spice_ffi::spice_channel_connect(chan_ptr) };
                    debug!(sessionId = %s_id, channel = %type_name, ret, "Connecting SpiceInputsChannel");
                } else if type_name == "SpiceMainChannel" {
                    unsafe { spice_ffi::g_object_ref(chan_ptr); }
                    *m_slot.lock().unwrap() = Some(SafePtr(chan_ptr));
                    // Surface the main-channel link state -- if this never reaches
                    // OPENED (10) the server never sends the channel list and no
                    // Display/Inputs channel is ever created.
                    let s_id_ev = s_id.clone();
                    let link_up = channel_main_connected.clone();
                    let link_seen = channel_main_ever_connected.clone();
                    chan.connect("channel-event", false, move |event_args| {
                        use glib::translate::ToGlibPtr;
                        let event = unsafe {
                            let raw_val = event_args[1].to_glib_none().0;
                            glib::gobject_ffi::g_value_get_enum(raw_val)
                        };
                        if event == 10 { // SPICE_CHANNEL_OPENED
                            link_up.store(true, Ordering::Release);
                            link_seen.store(true, Ordering::Release);
                            // Client mouse mode makes the browser-side pointer
                            // authoritative and asks SPICE to hide the guest
                            // cursor. Request it on every main-channel
                            // generation: QEMU replacement during reboot resets
                            // negotiated mouse mode.
                            if let Ok(main) = event_args[0].get::<glib::Object>() {
                                unsafe {
                                    spice_ffi::spice_main_channel_request_mouse_mode(
                                        main.as_ptr() as *mut c_void,
                                        2, // SPICE_MOUSE_MODE_CLIENT
                                    );
                                }
                            }
                        } else if event == 12 || event >= 20 {
                            link_up.store(false, Ordering::Release);
                        }
                        info!(sessionId = %s_id_ev, event = event, "SpiceMainChannel channel-event");
                        None
                    });
                    // Browser input uses absolute coordinates.
                    chan.connect("main-mouse-update", false, move |args| {
                        if let Ok(main) = args[0].get::<glib::Object>() {
                            if main.property::<i32>("mouse-mode") != 2 {
                                unsafe { spice_ffi::spice_main_channel_request_mouse_mode(main.as_ptr() as *mut c_void, 2); }
                            }
                        }
                        None
                    });
                    let ret = unsafe { spice_ffi::spice_channel_connect(chan_ptr) };
                    debug!(sessionId = %s_id, channel = %type_name, ret, "Connected SpiceMainChannel");
                }

                None
            });

            // A guest reboot tears down and recreates SPICE channels while the
            // QEMU process and SpiceSession remain alive. Clear our retained
            // channel references as soon as spice-gtk destroys them; otherwise
            // channel-new mistakes the post-boot playback/record channels for
            // duplicates and input/frame extraction keep stale pointers.
            let s_id_destroy = session_id.clone();
            let d_slot = display_slot.clone();
            let i_slot = inputs_slot.clone();
            let m_slot = main_slot.clone();
            let pb_slot = playback_slot.clone();
            let r_slot = destroy_record_slot;
            let record_state = destroy_record_format;
            let dirty = frame_dirty.clone();
            session.connect("channel-destroy", false, move |args| {
                let Ok(channel) = args[1].get::<glib::Object>() else { return None; };
                let pointer = channel.as_ptr() as *mut c_void;
                let type_name = channel.type_().name().to_string();
                let removed = match type_name.as_str() {
                    "SpiceDisplayChannel" => SpiceVmSource::take_matching_channel(&d_slot, pointer),
                    "SpiceInputsChannel" => SpiceVmSource::take_matching_channel(&i_slot, pointer),
                    "SpiceMainChannel" => SpiceVmSource::take_matching_channel(&m_slot, pointer),
                    "SpicePlaybackChannel" => SpiceVmSource::take_matching_channel(&pb_slot, pointer),
                    "SpiceRecordChannel" => {
                        *record_state.lock().unwrap() = None;
                        SpiceVmSource::take_matching_channel(&r_slot, pointer)
                    }
                    _ => None,
                };
                if let Some(retained) = removed {
                    unsafe { spice_ffi::g_object_unref(retained.as_ptr()); }
                    dirty.store(true, Ordering::Release);
                    info!(sessionId = %s_id_destroy, channel = %type_name, "Released destroyed SPICE channel; waiting for replacement");
                }
                None
            });

            let connect_ret = unsafe { spice_ffi::spice_session_connect(raw_session) };
            if connect_ret == 0 {
                return Err(SourceError::ConnectionFailed(format!("Failed to connect SPICE session to {}", socket_path)));
            }

            // Register session object on GLib thread to keep signal handlers alive
            bridge_ref.register_spice_session(session_id.clone(), session);
            *session_slot.lock().unwrap() = Some(SafePtr(raw_session));

            // Incus implements an in-guest reboot by replacing QEMU. Its SPICE
            // Unix socket is therefore a new server even though the pathname is
            // unchanged. spice-gtk does not reconnect the existing session to
            // that replacement automatically. Once a previously-open main
            // channel goes down, reconnect the retained SpiceSession in place;
            // channel-destroy/new handlers replace all generation-bound channel
            // pointers while the WebRTC/GStreamer pipeline stays alive.
            let reconnect_id = session_id.clone();
            let reconnect_running = running_ref.clone();
            let reconnect_up = main_connected.clone();
            let reconnect_seen = main_ever_connected.clone();
            let reconnect_session = SafePtr(raw_session);
            glib::timeout_add_local(std::time::Duration::from_secs(2), move || {
                if !reconnect_running.load(Ordering::Acquire) {
                    return glib::ControlFlow::Break;
                }
                if SpiceVmSource::should_reconnect(
                    reconnect_running.load(Ordering::Acquire),
                    reconnect_seen.load(Ordering::Acquire),
                    reconnect_up.load(Ordering::Acquire),
                ) {
                    info!(sessionId = %reconnect_id, "Reconnecting SPICE session after server replacement");
                    unsafe {
                        spice_ffi::spice_session_disconnect(reconnect_session.as_ptr());
                        spice_ffi::spice_session_connect(reconnect_session.as_ptr());
                    }
                }
                glib::ControlFlow::Continue
            });
            info!(sessionId = %session_id, "SPICE session connected and registered on GLib thread");
            Ok(())
        })?;

        // Watchdog: a healthy SPICE server publishes a DisplayChannel within a
        // second of the main-channel handshake. If it does not, the browser
        // just sees "waiting for video frame" forever -- make that loud.
        let display_probe = self.display_chan.clone();
        let running_probe = self.running.clone();
        let wd_id = self.id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(8)).await;
            if running_probe.load(Ordering::Relaxed) && display_probe.lock().unwrap().is_none() {
                error!(
                    sessionId = %wd_id,
                    "No SpiceDisplayChannel 8s after connect -- SPICE server is not exposing a display surface (check VM graphics device / QEMU -spice display init)"
                );
            }
        });

        Ok(())
    }

    fn on_peer_created(&mut self, webrtc: &gstreamer::Element) -> Result<(), SourceError> {
        let Some(mic_weak) = self.microphone_bin.clone() else { return Ok(()) };
        crate::webrtc::transport::link_incoming_microphone(webrtc, mic_weak, self.id.clone());
        Ok(())
    }

    fn on_pipeline_created(&mut self, pipeline: &gstreamer::Pipeline) -> Result<(), SourceError> {
        info!(sessionId = %self.id, "SpiceVmSource::on_pipeline_created: locating appsrc element");

        let appsrc_elem = pipeline
            .by_name("videosrc")
            .ok_or_else(|| SourceError::Gstreamer("Element 'videosrc' not found in pipeline".to_string()))?;

        // Locate optional audio appsrc element
        if let Some(audio_elem) = pipeline.by_name("audiosrc") {
            if let Ok(audio_appsrc) = audio_elem.dynamic_cast::<gstreamer_app::AppSrc>() {
                info!(sessionId = %self.id, "SpiceVmSource: Hooked audiosrc element for guest audio");
                let (rate, channels) = *self.playback_format.lock().unwrap();
                audio_appsrc.set_caps(Some(&pcm_caps(rate, channels)));
                *self.audio_appsrc.lock().unwrap() = Some(audio_appsrc);
            }
        }

        // Decode browser microphone audio into this VM's record channel only.
        // Bounded buffers keep a stalled guest from accumulating old speech.
        let microphone = gstreamer::parse::bin_from_description(
            "queue max-size-buffers=5 leaky=downstream ! rtpopusdepay ! opusdec ! audioconvert ! audioresample ! capsfilter name=miccaps caps=audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=2 ! appsink name=micsink sync=false async=false max-buffers=5 drop=true", true)
            .map_err(|e| SourceError::Gstreamer(e.to_string()))?;
        let filter = microphone.by_name("miccaps").unwrap();
        if let Some((rate, channels)) = *self.record_format.lock().unwrap() {
            filter.set_property("caps", pcm_caps(rate, channels));
        }
        *self.microphone_caps.lock().unwrap() = Some(filter);
        let sink = microphone.by_name("micsink").unwrap().dynamic_cast::<gstreamer_app::AppSink>().unwrap();
        let record_slot = self.record_chan.clone();
        let record_format = self.record_format.clone();
        let microphone_packets = self.microphone_packets.clone();
        let microphone_bytes = self.microphone_bytes.clone();
        let bridge = self.bridge.clone().unwrap();
        let started = std::time::Instant::now();
        sink.set_callbacks(gstreamer_app::AppSinkCallbacks::builder().new_sample(move |sink| {
            let sample = sink.pull_sample().map_err(|_| gstreamer::FlowError::Eos)?;
            let buffer = sample.buffer().ok_or(gstreamer::FlowError::Error)?;
            let map = buffer.map_readable().map_err(|_| gstreamer::FlowError::Error)?;
            let data = map.as_slice().to_vec();
            microphone_packets.fetch_add(1, Ordering::Relaxed);
            microphone_bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            let slot = record_slot.clone();
            let format = record_format.clone();
            let timestamp = started.elapsed().as_millis() as u32;
            bridge.run_on_glib(move || {
                if format.lock().unwrap().is_some() {
                    if let Some(channel) = *slot.lock().unwrap() {
                        unsafe { spice_ffi::spice_record_channel_send_data(channel.as_ptr(), data.as_ptr(), data.len(), timestamp); }
                    }
                }
            });
            Ok(gstreamer::FlowSuccess::Ok)
        }).build());
        pipeline.add(&microphone).map_err(|e| SourceError::Gstreamer(e.to_string()))?;
        self.microphone_bin = Some(microphone.downgrade());
        microphone.sync_state_with_parent().map_err(|e| SourceError::Gstreamer(e.to_string()))?;

        let appsrc = appsrc_elem
            .dynamic_cast::<gstreamer_app::AppSrc>()
            .map_err(|_| SourceError::Gstreamer("Element 'videosrc' is not a gstreamer_app::AppSrc".to_string()))?;

        // Configure initial caps from primary info
        let (width, height, _) = *self.primary_info.lock().unwrap();
        let caps = gstreamer::Caps::builder("video/x-raw")
            .field("format", "BGRx")
            .field("width", width)
            .field("height", height)
            .field("framerate", gstreamer::Fraction::new(30, 1))
            .build();
        appsrc.set_caps(Some(&caps));

        *self.appsrc.lock().unwrap() = Some(appsrc.clone());

        // Spawn periodic 30 fps frame pumping task
        let display_slot = self.display_chan.clone();
        let appsrc_slot = self.appsrc.clone();
        let primary_info = self.primary_info.clone();
        let running = self.running.clone();
        let bridge = self.bridge.clone().unwrap();
        let session_id = self.id.clone();

        let frame_dirty = self.frame_dirty.clone();
        let playback_packets = self.playback_packets.clone();
        let playback_bytes = self.playback_bytes.clone();
        let microphone_packets = self.microphone_packets.clone();
        let microphone_bytes = self.microphone_bytes.clone();
        self.frame_task = Some(tokio::spawn(async move {
            info!(sessionId = %session_id, "Starting SPICE frame pump loop at 30 FPS");
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(33));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut logged_first_frame = false;
            let mut last_frame = std::time::Instant::now();
            let mut last_fingerprint: Option<u64> = None;
            let mut damage_unreliable = false;
            let mut frames_extracted = 0u64;
            let mut frames_pushed = 0u64;
            let mut frame_push_failures = 0u64;
            let mut last_health = std::time::Instant::now();

            while running.load(Ordering::Relaxed) {
                interval.tick().await;
                let damaged = frame_dirty.swap(false, Ordering::AcqRel);
                // Normally SPICE damage drives capture. Poll twice per second
                // as a guard: some QEMU/SPICE display transitions stop emitting
                // invalidations even though the primary surface keeps changing.
                // Once that is observed, keep polling for this session: QEMU
                // does not reliably resume damage after a primary recreation.
                if logged_first_frame && !damage_unreliable && !damaged
                    && last_frame.elapsed() < std::time::Duration::from_millis(500) {
                    continue;
                }

                let chan_opt = *display_slot.lock().unwrap();
                let appsrc_opt = appsrc_slot.lock().unwrap().clone();

                if let (Some(chan_ptr), Some(appsrc)) = (chan_opt, appsrc_opt) {
                    // Extract primary framebuffer on GLib thread safely
                    let frame_opt = bridge.run_on_glib_async(move || {
                        let mut primary = spice_ffi::SpiceDisplayPrimary::default();
                        let ret = unsafe { spice_ffi::spice_display_channel_get_primary(chan_ptr.as_ptr(), 0, &mut primary) };
                        if ret != 0 && !primary.data.is_null() && primary.width > 0 && primary.height > 0 {
                            let w = primary.width as usize;
                            let h = primary.height as usize;
                            let src_stride = primary.stride.max(primary.width * 4) as usize;
                            let dst_stride = w * 4;
                            let src = unsafe {
                                std::slice::from_raw_parts(primary.data, src_stride * h)
                            };
                            // Repack to a tight stride. GStreamer's raw-video caps
                            // imply stride == width*4 with no padding; a SPICE
                            // surface can be padded to a wider alignment, and
                            // handing that straight through shears every frame.
                            let mut packed = vec![0u8; dst_stride * h];
                            if src_stride == dst_stride {
                                packed.copy_from_slice(&src[..dst_stride * h]);
                            } else {
                                for row in 0..h {
                                    packed[row * dst_stride..(row + 1) * dst_stride]
                                        .copy_from_slice(&src[row * src_stride..row * src_stride + dst_stride]);
                                }
                            }
                            Some((packed, primary.width, primary.height))
                        } else {
                            None
                        }
                    }).await;

                    let frame_opt = match frame_opt {
                        Ok(frame) => frame,
                        Err(error) => {
                            tracing::warn!(sessionId = %session_id, %error, "GLib frame extraction stopped");
                            break;
                        }
                    };
                    if let Some((frame_data, w, h)) = frame_opt {
                        frames_extracted += 1;
                        // A cheap, evenly sampled fingerprint detects a changing
                        // primary surface when SPICE damage notifications have
                        // gone silent. Once detected, push every polled frame:
                        // sparse sampling can miss cursor and localized window
                        // updates and must not suppress live desktop motion.
                        let mut fingerprint = ((w as u64) << 32) ^ h as u64;
                        let step = (frame_data.len() / 2048).max(1);
                        for (index, byte) in frame_data.iter().step_by(step).enumerate() {
                            fingerprint = fingerprint.rotate_left(5)
                                ^ ((*byte as u64) + index as u64 * 0x9e37_79b1);
                        }
                        let content_changed = last_fingerprint
                            .map(|previous| previous != fingerprint)
                            .unwrap_or(true);
                        last_fingerprint = Some(fingerprint);
                        if !damaged && content_changed {
                            if !damage_unreliable {
                                tracing::warn!(sessionId = %session_id, "SPICE damage notifications stalled; enabling persistent frame polling");
                            }
                            damage_unreliable = true;
                        }
                        if logged_first_frame && !damage_unreliable && !damaged && !content_changed
                            && last_frame.elapsed() < std::time::Duration::from_secs(1) {
                            continue;
                        }

                        // Dynamically update caps if resolution changed (e.g. BIOS -> GRUB -> OS).
                        // The software videoconvert+videoscale after appsrc absorbs
                        // this without disturbing the encoder.
                        let (cur_w, cur_h, _) = *primary_info.lock().unwrap();
                        if cur_w != w || cur_h != h {
                            *primary_info.lock().unwrap() = (w, h, w * 4);
                            let new_caps = gstreamer::Caps::builder("video/x-raw")
                                .field("format", "BGRx")
                                .field("width", w)
                                .field("height", h)
                                .field("framerate", gstreamer::Fraction::new(30, 1))
                                .build();
                            appsrc.set_caps(Some(&new_caps));
                            info!(sessionId = %session_id, width = w, height = h, "SPICE resolution changed, updated appsrc caps");
                        }

                        let mut buffer = gstreamer::Buffer::from_slice(frame_data);
                        if let Some(buf_ref) = buffer.get_mut() {
                            // appsrc timestamps against pipeline running time, including startup gaps.
                            buf_ref.set_duration(gstreamer::ClockTime::from_nseconds(33_333_333));
                        }

                        last_frame = std::time::Instant::now();
                        let ret = appsrc.push_buffer(buffer);
                        if ret.is_ok() { frames_pushed += 1; } else { frame_push_failures += 1; }
                        if !logged_first_frame {
                            info!(sessionId = %session_id, ret = ?ret, width = w, height = h, "Pushed first live SPICE video frame to WebRTC pipeline!");
                            logged_first_frame = true;
                        } else if let Err(e) = ret {
                            debug!(sessionId = %session_id, error = ?e, "SPICE appsrc push_buffer error");
                        }
                    }
                }
                if last_health.elapsed() >= std::time::Duration::from_secs(5) {
                    info!(
                        sessionId = %session_id,
                        framesExtracted = frames_extracted,
                        framesPushed = frames_pushed,
                        framePushFailures = frame_push_failures,
                        damageFallback = damage_unreliable,
                        playbackPackets = playback_packets.swap(0, Ordering::Relaxed),
                        playbackBytes = playback_bytes.swap(0, Ordering::Relaxed),
                        microphonePackets = microphone_packets.swap(0, Ordering::Relaxed),
                        microphoneBytes = microphone_bytes.swap(0, Ordering::Relaxed),
                        "SPICE streaming health (5s window)"
                    );
                    frames_extracted = 0;
                    frames_pushed = 0;
                    frame_push_failures = 0;
                    last_health = std::time::Instant::now();
                }
            }
            debug!(sessionId = %session_id, "Exited SPICE frame pump loop");
        }));

        Ok(())
    }

    async fn stop(&mut self) -> Result<(), SourceError> {
        info!(sessionId = %self.id, "Stopping SpiceVmSource");
        self.running.store(false, Ordering::SeqCst);

        if let Some(task) = self.frame_task.take() {
            task.abort();
        }

        if let Some(bridge) = self.bridge.take() {
            let session_opt = self.session_ptr.lock().unwrap().take();
            let display_opt = self.display_chan.lock().unwrap().take();
            let inputs_opt = self.inputs_chan.lock().unwrap().take();
            let main_opt = self.main_chan.lock().unwrap().take();
            let playback_opt = self.playback_chan.lock().unwrap().take();
            let record_opt = self.record_chan.lock().unwrap().take();
            *self.record_format.lock().unwrap() = None;
            let s_id = self.id.clone();

            bridge.run_on_glib(move || {
                if let Some(chan) = display_opt {
                    unsafe { spice_ffi::g_object_unref(chan.as_ptr()); }
                }
                if let Some(chan) = inputs_opt {
                    unsafe { spice_ffi::g_object_unref(chan.as_ptr()); }
                }
                if let Some(chan) = main_opt {
                    unsafe { spice_ffi::g_object_unref(chan.as_ptr()); }
                }
                if let Some(chan) = playback_opt {
                    unsafe { spice_ffi::g_object_unref(chan.as_ptr()); }
                }
                if let Some(chan) = record_opt {
                    unsafe { spice_ffi::g_object_unref(chan.as_ptr()); }
                }
                if let Some(session) = session_opt {
                    unsafe {
                        spice_ffi::spice_session_disconnect(session.as_ptr());
                    }
                }
            });

            bridge.remove_spice_session(s_id);
        }

        *self.appsrc.lock().unwrap() = None;
        *self.audio_appsrc.lock().unwrap() = None;
        *self.microphone_caps.lock().unwrap() = None;
        Ok(())
    }

    async fn apply_display_target(&mut self, target: &DisplayTarget) -> Result<(), SourceError> {
        debug!(
            sessionId = %self.id,
            width = target.width,
            height = target.height,
            "SPICE guest display scaling target updated"
        );

        *self.current_target.lock().unwrap() = target.clone();

        // This is an encoder/viewer target, not guest monitor geometry.
        // The Xwayland-based SPICE agent cannot authoritatively resize Wayfire.
        // Input always maps to the actual SPICE primary; videoscale handles the
        // independent encoded size without changing the guest's input space.
        Ok(())
    }

    async fn handle_input(&mut self, event: &InputMessage) -> Result<(), SourceError> {
        let inputs_chan = match *self.inputs_chan.lock().unwrap() {
            Some(ch) => ch,
            None => return Ok(()),
        };

        let (disp_w, disp_h, _) = *self.primary_info.lock().unwrap();
        let pressed_buttons = self.pressed_mouse_buttons.clone();
        let bridge = match self.bridge.as_ref() {
            Some(b) => b.clone(),
            None => return Ok(()),
        };

        match event {
            InputMessage::Pointer { x, y, .. } => {
                let target = self.current_target.lock().unwrap().clone();
                let (px, py) = letterbox_to_guest(*x, *y, target.width, target.height, disp_w, disp_h);

                let btn_mask = Self::calculate_button_mask(&pressed_buttons.lock().unwrap());
                bridge.dispatch(move || unsafe {
                    spice_ffi::spice_inputs_channel_position(inputs_chan.as_ptr(), px, py, 0, btn_mask);
                });
            }

            InputMessage::PointerButton { button, down, x, y, .. } => {
                let target = self.current_target.lock().unwrap().clone();
                let (px, py) = letterbox_to_guest(*x, *y, target.width, target.height, disp_w, disp_h);

                // Map standard browser button (0: Left, 1: Middle, 2: Right) to SPICE buttons (1: Left, 2: Middle, 3: Right)
                let spice_btn = match button {
                    0 => 1, // Left
                    1 => 2, // Middle
                    2 => 3, // Right
                    b => (*b as i32) + 1,
                };

                let is_down = *down;
                let mut pressed = pressed_buttons.lock().unwrap();
                if is_down {
                    pressed.insert(spice_btn);
                } else {
                    pressed.remove(&spice_btn);
                }
                let btn_mask = Self::calculate_button_mask(&pressed);

                bridge.dispatch(move || unsafe {
                    spice_ffi::spice_inputs_channel_position(inputs_chan.as_ptr(), px, py, 0, btn_mask);
                    if is_down {
                        spice_ffi::spice_inputs_channel_button_press(inputs_chan.as_ptr(), spice_btn, btn_mask);
                    } else {
                        spice_ffi::spice_inputs_channel_button_release(inputs_chan.as_ptr(), spice_btn, btn_mask);
                    }
                });
            }

            InputMessage::Wheel { dy, .. } => {
                let btn_mask = Self::calculate_button_mask(&pressed_buttons.lock().unwrap());
                let spice_btn = if *dy < 0.0 { 4 } else { 5 }; // 4: Up, 5: Down
                bridge.dispatch(move || unsafe {
                    spice_ffi::spice_inputs_channel_button_press(inputs_chan.as_ptr(), spice_btn, btn_mask);
                    spice_ffi::spice_inputs_channel_button_release(inputs_chan.as_ptr(), spice_btn, btn_mask);
                });
            }

            InputMessage::Keydown { code, .. } => {
                if let Some(scancode) = dom_code_to_xt_scancode(code) {
                    bridge.dispatch(move || unsafe {
                        spice_ffi::spice_inputs_channel_key_press(inputs_chan.as_ptr(), scancode);
                    });
                } else {
                    debug!("Unhandled DOM keydown code: {}", code);
                }
            }

            InputMessage::Keyup { code, .. } => {
                if let Some(scancode) = dom_code_to_xt_scancode(code) {
                    bridge.dispatch(move || unsafe {
                        spice_ffi::spice_inputs_channel_key_release(inputs_chan.as_ptr(), scancode);
                    });
                } else {
                    debug!("Unhandled DOM keyup code: {}", code);
                }
            }

            _ => {}
        }

        Ok(())
    }

    async fn handle_raw_input(&mut self, text: &str) -> Result<(), SourceError> {
        // Support deserializing raw JSON messages from DataChannels
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
            let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match msg_type {
                "pointer-motion-absolute" => {
                    let x = val.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let y = val.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let norm_x = val.get("normalizedX").and_then(|v| v.as_f64());
                    let norm_y = val.get("normalizedY").and_then(|v| v.as_f64());

                    let inputs_chan = match *self.inputs_chan.lock().unwrap() {
                        Some(ch) => ch,
                        None => return Ok(()),
                    };
                    let (disp_w, disp_h, _) = *self.primary_info.lock().unwrap();

                    // Normalized positions are fractions of the encoded frame, which letterboxes
                    // the guest screen: map through the letterbox like target-pixel positions.
                    let target = self.current_target.lock().unwrap().clone();
                    let (fx, fy) = match (norm_x, norm_y) {
                        (Some(nx), Some(ny)) => (nx.clamp(0.0, 1.0) * target.width as f64, ny.clamp(0.0, 1.0) * target.height as f64),
                        _ => (x, y),
                    };
                    let (px, py) = letterbox_to_guest(fx, fy, target.width, target.height, disp_w, disp_h);

                    let btn_mask = Self::calculate_button_mask(&self.pressed_mouse_buttons.lock().unwrap());
                    if let Some(bridge) = self.bridge.as_ref() {
                        bridge.dispatch(move || unsafe {
                            spice_ffi::spice_inputs_channel_position(inputs_chan.as_ptr(), px, py, 0, btn_mask);
                        });
                    }
                }
                "pointer-button" => {
                    let button = val.get("button").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let state = val.get("state").and_then(|v| v.as_str()).unwrap_or("up");
                    let down = state == "down";
                    let x = val.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let y = val.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let norm_x = val.get("normalizedX").and_then(|v| v.as_f64());
                    let norm_y = val.get("normalizedY").and_then(|v| v.as_f64());

                    let inputs_chan = match *self.inputs_chan.lock().unwrap() {
                        Some(ch) => ch,
                        None => return Ok(()),
                    };
                    let (disp_w, disp_h, _) = *self.primary_info.lock().unwrap();

                    // Normalized positions are fractions of the encoded frame, which letterboxes
                    // the guest screen: map through the letterbox like target-pixel positions.
                    let target = self.current_target.lock().unwrap().clone();
                    let (fx, fy) = match (norm_x, norm_y) {
                        (Some(nx), Some(ny)) => (nx.clamp(0.0, 1.0) * target.width as f64, ny.clamp(0.0, 1.0) * target.height as f64),
                        _ => (x, y),
                    };
                    let (px, py) = letterbox_to_guest(fx, fy, target.width, target.height, disp_w, disp_h);

                    let spice_btn = match button {
                        0 => 1, // Left
                        1 => 2, // Middle
                        2 => 3, // Right
                        b => (b as i32) + 1,
                    };

                    let mut pressed = self.pressed_mouse_buttons.lock().unwrap();
                    if down {
                        pressed.insert(spice_btn);
                    } else {
                        pressed.remove(&spice_btn);
                    }
                    let btn_mask = Self::calculate_button_mask(&pressed);

                    if let Some(bridge) = self.bridge.as_ref() {
                        bridge.dispatch(move || unsafe {
                            spice_ffi::spice_inputs_channel_position(inputs_chan.as_ptr(), px, py, 0, btn_mask);
                            if down {
                                spice_ffi::spice_inputs_channel_button_press(inputs_chan.as_ptr(), spice_btn, btn_mask);
                            } else {
                                spice_ffi::spice_inputs_channel_button_release(inputs_chan.as_ptr(), spice_btn, btn_mask);
                            }
                        });
                    }
                    return Ok(());
                }
                "wheel" => {
                    let dx = val.get("deltaX").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let dy = val.get("deltaY").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    return self.handle_input(&InputMessage::Wheel {
                        dx,
                        dy,
                        x: 0.0,
                        y: 0.0,
                        seq: None,
                        sent_at: None,
                    }).await;
                }
                "key" => {
                    let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let key = val.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let state = val.get("state").and_then(|v| v.as_str()).unwrap_or("up");
                    if state == "down" {
                        return self.handle_input(&InputMessage::Keydown {
                            key,
                            code,
                            key_code: None,
                            modifiers: None,
                            seq: None,
                            sent_at: None,
                        }).await;
                    } else {
                        return self.handle_input(&InputMessage::Keyup {
                            key,
                            code,
                            key_code: None,
                            modifiers: None,
                            seq: None,
                            sent_at: None,
                        }).await;
                    }
                }
                _ => {
                    if let Ok(msg) = serde_json::from_value::<InputMessage>(val) {
                        return self.handle_input(&msg).await;
                    }
                }
            }
        }
        Ok(())
    }

    fn build_pipeline_desc(&mut self, _session_id: &str, target: &DisplayTarget) -> Result<String, SourceError> {
        let width = if target.width > 0 { target.width } else { 1280 };
        let height = if target.height > 0 { target.height } else { 800 };

        // The guest steps through several primary-surface resolutions while
        // booting, and again ~20s in when the compositor starts. The VA
        // elements (vapostproc, vah264enc) do NOT renegotiate resolution
        // mid-stream and produce sheared/garbage frames afterwards. Put a
        // SOFTWARE videoconvert+videoscale right after appsrc feeding a fixed
        // capsfilter: software scale/convert absorb every appsrc caps change
        // silently, and nothing downstream of the capsfilter ever sees one.
        // add-borders=true letterboxes the guest screen inside the fixed frame:
        // filling it stretched a 1280x800 console across a wide viewer
        // (2026-12-04). Pointer input is mapped through the same letterbox
        // (letterbox_to_guest).
        let (out_w, out_h) = crate::source::geometry::stream_output_size(target);
        let rescale = format!(
            "! videoconvert name=swconvert ! videoscale name=swscale add-borders=true \
             ! capsfilter name=swcaps caps=video/x-raw,format=BGRx,width={out_w},height={out_h},pixel-aspect-ratio=1/1"
        );

        // Use the shared codec policy for every source, including explicit software overrides.
        let encoder = crate::source::encoder::select_video_encoder(2_500_000, 30);
        let encoding_name = encoder.encoding_name;
        let payload_type = encoder.rtp_payload_type;
        let video_enc = encoder.pipeline_str;

        let desc = format!(
            r#"
            webrtcbin name=webrtc bundle-policy=max-bundle
            appsrc name=videosrc is-live=true format=time do-timestamp=true max-buffers=2 max-bytes=0 max-time=0 leaky-type=downstream caps=video/x-raw,format=BGRx,width={width},height={height},framerate=30/1
              ! queue name=videoqueue max-size-buffers=2 leaky=downstream
              {rescale}
              ! queue max-size-buffers=2 leaky=downstream
              {video_enc}
              ! queue name=videowebrtcqueue max-size-buffers=0 max-size-bytes=0 max-size-time=100000000
              ! capsfilter name=videortpcaps caps=application/x-rtp,media=video,encoding-name={encoding_name},payload={payload_type},clock-rate=90000
              ! webrtc.
            appsrc name=audiosrc is-live=true format=time do-timestamp=false max-buffers=10 max-bytes=0 max-time=0 leaky-type=downstream caps=audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=2
              ! queue max-size-buffers=5 leaky=downstream
              ! audioconvert ! audioresample
              ! opusenc audio-type=restricted-lowdelay bitrate=128000
              ! rtpopuspay name=audiopay
              ! queue max-size-buffers=5 leaky=downstream
              ! application/x-rtp,media=audio,encoding-name=OPUS,clock-rate=48000
              ! webrtc.
            "#,
            width = width,
            height = height,
            rescale = rescale,
            video_enc = video_enc,
            encoding_name = encoding_name,
            payload_type = payload_type
        );

        Ok(desc)
    }
}

fn pcm_caps(rate: i32, channels: i32) -> gstreamer::Caps {
    gstreamer::Caps::builder("audio/x-raw")
        .field("format", "S16LE").field("layout", "interleaved")
        .field("rate", rate).field("channels", channels).build()
}

/// Maps DOM KeyboardEvent.code string to PC XT scancode (Set 1)
pub fn dom_code_to_xt_scancode(code: &str) -> Option<u32> {
    match code {
        "Escape" => Some(1),
        "Digit1" => Some(2),
        "Digit2" => Some(3),
        "Digit3" => Some(4),
        "Digit4" => Some(5),
        "Digit5" => Some(6),
        "Digit6" => Some(7),
        "Digit7" => Some(8),
        "Digit8" => Some(9),
        "Digit9" => Some(10),
        "Digit0" => Some(11),
        "Minus" => Some(12),
        "Equal" => Some(13),
        "Backspace" => Some(14),
        "Tab" => Some(15),
        "KeyQ" => Some(16),
        "KeyW" => Some(17),
        "KeyE" => Some(18),
        "KeyR" => Some(19),
        "KeyT" => Some(20),
        "KeyY" => Some(21),
        "KeyU" => Some(22),
        "KeyI" => Some(23),
        "KeyO" => Some(24),
        "KeyP" => Some(25),
        "BracketLeft" => Some(26),
        "BracketRight" => Some(27),
        "Enter" => Some(28),
        "ControlLeft" => Some(29),
        "KeyA" => Some(30),
        "KeyS" => Some(31),
        "KeyD" => Some(32),
        "KeyF" => Some(33),
        "KeyG" => Some(34),
        "KeyH" => Some(35),
        "KeyJ" => Some(36),
        "KeyK" => Some(37),
        "KeyL" => Some(38),
        "Semicolon" => Some(39),
        "Quote" => Some(40),
        "Backquote" => Some(41),
        "ShiftLeft" => Some(42),
        "Backslash" => Some(43),
        "KeyZ" => Some(44),
        "KeyX" => Some(45),
        "KeyC" => Some(46),
        "KeyV" => Some(47),
        "KeyB" => Some(48),
        "KeyN" => Some(49),
        "KeyM" => Some(50),
        "Comma" => Some(51),
        "Period" => Some(52),
        "Slash" => Some(53),
        "ShiftRight" => Some(54),
        "NumpadMultiply" => Some(55),
        "AltLeft" => Some(56),
        "Space" => Some(57),
        "CapsLock" => Some(58),
        "F1" => Some(59),
        "F2" => Some(60),
        "F3" => Some(61),
        "F4" => Some(62),
        "F5" => Some(63),
        "F6" => Some(64),
        "F7" => Some(65),
        "F8" => Some(66),
        "F9" => Some(67),
        "F10" => Some(68),
        "NumLock" => Some(69),
        "ScrollLock" => Some(70),
        "Numpad7" => Some(71),
        "Numpad8" => Some(72),
        "Numpad9" => Some(73),
        "NumpadSubtract" => Some(74),
        "Numpad4" => Some(75),
        "Numpad5" => Some(76),
        "Numpad6" => Some(77),
        "NumpadAdd" => Some(78),
        "Numpad1" => Some(79),
        "Numpad2" => Some(80),
        "Numpad3" => Some(81),
        "Numpad0" => Some(82),
        "NumpadDecimal" => Some(83),
        "F11" => Some(87),
        "F12" => Some(88),
        // spice-gtk's modified XT set 1 representation drops the 0xe0 byte
        // and sets bit 8. Passing packed 0xe0xx values silently corrupts all
        // extended keys, including Super, navigation and right modifiers.
        "NumpadEnter" => Some(0x11c),
        "ControlRight" => Some(0x11d),
        "NumpadDivide" => Some(0x135),
        "AltRight" => Some(0x138),
        "Home" => Some(0x147),
        "ArrowUp" => Some(0x148),
        "PageUp" => Some(0x149),
        "ArrowLeft" => Some(0x14b),
        "ArrowRight" => Some(0x14d),
        "End" => Some(0x14f),
        "ArrowDown" => Some(0x150),
        "PageDown" => Some(0x151),
        "Insert" => Some(0x152),
        "Delete" => Some(0x153),
        "MetaLeft" => Some(0x15b),
        "MetaRight" => Some(0x15c),
        _ => None,
    }
}

#[cfg(test)]
mod scancode_tests {
    use super::{dom_code_to_xt_scancode, SafePtr, SpiceVmSource};
    use std::ffi::c_void;
    use std::sync::Mutex;

    #[test]
    fn maps_spice_extended_scancodes_with_bit_eight() {
        assert_eq!(dom_code_to_xt_scancode("MetaLeft"), Some(0x15b));
        assert_eq!(dom_code_to_xt_scancode("MetaRight"), Some(0x15c));
        assert_eq!(dom_code_to_xt_scancode("ArrowUp"), Some(0x148));
        assert_eq!(dom_code_to_xt_scancode("ControlRight"), Some(0x11d));
    }

    #[test]
    fn retains_plain_xt_set_one_scancodes() {
        assert_eq!(dom_code_to_xt_scancode("KeyA"), Some(0x1e));
        assert_eq!(dom_code_to_xt_scancode("Enter"), Some(0x1c));
    }

    #[test]
    fn channel_destroy_only_releases_the_matching_generation() {
        let old = 0x1000usize as *mut c_void;
        let replacement = 0x2000usize as *mut c_void;
        let slot = Mutex::new(Some(SafePtr(replacement)));

        assert!(SpiceVmSource::take_matching_channel(&slot, old).is_none());
        assert_eq!(slot.lock().unwrap().unwrap().as_ptr(), replacement);
        assert_eq!(
            SpiceVmSource::take_matching_channel(&slot, replacement)
                .unwrap()
                .as_ptr(),
            replacement
        );
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn reconnect_requires_a_previously_open_live_session() {
        assert!(!SpiceVmSource::should_reconnect(true, false, false));
        assert!(!SpiceVmSource::should_reconnect(true, true, true));
        assert!(!SpiceVmSource::should_reconnect(false, true, false));
        assert!(SpiceVmSource::should_reconnect(true, true, false));
    }
}

/// Maps a pointer position in the encoded frame (the display target) to guest screen pixels.
/// The guest screen is letterboxed inside the frame with its aspect ratio kept (videoscale
/// add-borders=true), so positions in the borders clamp to the nearest guest edge.
pub(crate) fn letterbox_to_guest(x: f64, y: f64, frame_w: u32, frame_h: u32, guest_w: i32, guest_h: i32) -> (i32, i32) {
    if frame_w == 0 || frame_h == 0 || guest_w <= 0 || guest_h <= 0 { return (0, 0); }
    let (fw, fh, gw, gh) = (frame_w as f64, frame_h as f64, guest_w as f64, guest_h as f64);
    let scale = f64::min(fw / gw, fh / gh);
    let (cw, ch) = (gw * scale, gh * scale);
    let (ox, oy) = ((fw - cw) / 2.0, (fh - ch) / 2.0);
    let nx = ((x - ox) / cw).clamp(0.0, 1.0);
    let ny = ((y - oy) / ch).clamp(0.0, 1.0);
    ((nx * gw).round() as i32, (ny * gh).round() as i32)
}

#[cfg(test)]
mod letterbox_tests {
    use super::letterbox_to_guest;

    #[test]
    fn a_wide_frame_pillarboxes_the_guest_and_maps_through_it() {
        // 1920x830 frame, 1280x800 guest: content 1328x830 centred, 296 px bars each side.
        assert_eq!(letterbox_to_guest(296.0, 0.0, 1920, 830, 1280, 800), (0, 0));
        assert_eq!(letterbox_to_guest(960.0, 415.0, 1920, 830, 1280, 800), (640, 400));
        assert_eq!(letterbox_to_guest(1624.0, 830.0, 1920, 830, 1280, 800), (1280, 800));
        assert_eq!(letterbox_to_guest(10.0, 415.0, 1920, 830, 1280, 800), (0, 400), "a bar clamps to the edge");
    }

    #[test]
    fn a_matching_frame_maps_one_to_one() {
        assert_eq!(letterbox_to_guest(640.0, 400.0, 1280, 800, 1280, 800), (640, 400));
    }
}
