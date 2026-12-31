use std::sync::Arc;
use gstreamer::prelude::*;
use tokio::sync::{mpsc, Mutex};
use tracing::{debug, error, info, trace, warn};

use crate::control::protocol::{DisplayTarget, IceServerConfig};
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::session::viewer::VIEWER;
use crate::source::captures::{CaptureError, Captures};
use crate::source::monitors::View;
use crate::source::traits::StreamSource;
use crate::webrtc::signaling::{IceCandidateObject, SignalingMessage};

/// How long the media gets to be ready, and then, once a peer is answered, to start.
pub(crate) const START_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
/// Exit status when media cannot start: systemd restarts the worker.
pub(crate) const EXIT_MEDIA_FAILED: i32 = 76;

#[derive(Clone)]
pub struct WebRtcTransport {
    session_id: String,
    source: Arc<Mutex<Box<dyn StreamSource>>>,
    capabilities: SourceCapabilities,
    ice_servers: Vec<IceServerConfig>,
    bridge: GlibBridge,
    tokio_handle: tokio::runtime::Handle,
    pipeline: Arc<Mutex<Option<gstreamer::Pipeline>>>,
    webrtcbin: Arc<Mutex<Option<gstreamer::Element>>>,
    signaling_sender: Arc<Mutex<Option<mpsc::Sender<SignalingMessage>>>>,
    bus_watch: Arc<Mutex<Option<gstreamer::bus::BusWatchGuard>>>,
    input_worker: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    input_dispatcher: Arc<std::sync::Mutex<Option<Arc<crate::webrtc::data_channel::DataChannelDispatcher>>>>,
    last_display_config: Arc<Mutex<Option<(i32, i32, i32, bool)>>>,
    initial_display_target: Option<DisplayTarget>,
    /// What the viewer asked for last: another monitor is fitted into the same space.
    display_target: Arc<Mutex<Option<DisplayTarget>>>,
    /// DTLS fingerprint of the browser peer the current webrtcbin answered (one peer per webrtcbin).
    peer_fingerprint: Arc<Mutex<Option<String>>>,
    /// Drains incoming tracks no source consumes; reconnected to every peer's webrtcbin.
    fallback: Arc<std::sync::Mutex<Option<glib::WeakRef<gstreamer::Bin>>>>,
    /// A replacement peer's links, completed once its answer is set.
    pending_links: Arc<std::sync::Mutex<Option<PendingLinks>>>,
    /// Ends this session's signaling loop after a fatal media error (shared daemon only).
    fatal: Arc<tokio::sync::Notify>,
    /// Whether the viewer asked for no video, and the elements that are off for it.
    video_pause: Arc<crate::webrtc::pause::VideoPause>,
    /// The phone camera ingress, shadow sessions only.
    camera: Arc<std::sync::Mutex<Option<Arc<crate::camera::CameraIngress>>>>,
}

impl WebRtcTransport {
    pub fn new(
        session_id: String,
        source: Arc<Mutex<Box<dyn StreamSource>>>,
        capabilities: SourceCapabilities,
        ice_servers: Vec<IceServerConfig>,
        bridge: GlibBridge,
        initial_display_target: Option<DisplayTarget>,
    ) -> Self {
        let tokio_handle = tokio::runtime::Handle::current();
        Self {
            session_id,
            source,
            capabilities,
            ice_servers,
            bridge,
            tokio_handle,
            pipeline: Arc::new(Mutex::new(None)),
            webrtcbin: Arc::new(Mutex::new(None)),
            signaling_sender: Arc::new(Mutex::new(None)),
            bus_watch: Arc::new(Mutex::new(None)),
            input_worker: Arc::new(std::sync::Mutex::new(None)),
            input_dispatcher: Arc::new(std::sync::Mutex::new(None)),
            last_display_config: Arc::new(Mutex::new(None)),
            display_target: Arc::new(Mutex::new(initial_display_target.clone())),
            initial_display_target,
            peer_fingerprint: Arc::new(Mutex::new(None)),
            fallback: Arc::new(std::sync::Mutex::new(None)),
            pending_links: Arc::new(std::sync::Mutex::new(None)),
            fatal: Arc::new(tokio::sync::Notify::new()),
            video_pause: Default::default(),
            camera: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// A returning browser is a new peer: new ICE credentials, new DTLS identity, so it needs a
    /// new webrtcbin (answering it on the old one produced no viable candidates). Only the
    /// webrtcbin is replaced: capture, desktop audio and the encoders keep running, so a reload
    /// no longer rebuilds the portal session, PipeWire streams and audio modules (2026-12-04,
    /// review finding C1). If the replacement fails, the worker exits for a fresh one.
    async fn ensure_fresh_peer(&self, offer_sdp: &str) -> Result<(), String> {
        let incoming = offer_fingerprint(offer_sdp);
        let mut current = self.peer_fingerprint.lock().await;
        let fresh = needs_fresh_peer(current.as_deref(), incoming.as_deref());
        if fresh && current.is_some() {
            let started = std::time::Instant::now();
            match self.replace_peer().await {
                Ok(()) => info!(sessionId = %self.session_id, ms = started.elapsed().as_millis() as u64, "New browser peer: replaced webrtcbin, capture kept running"),
                Err(e) => {
                    warn!(sessionId = %self.session_id, error = %e, "Could not replace webrtcbin: ending the session");
                    drop(current);
                    self.teardown().await;
                    end_session(&self.fatal, 75);
                    return Err(format!("could not replace webrtcbin: {e}"));
                }
            }
        }
        if incoming.is_some() {
            *current = incoming;
        }
        Ok(())
    }

    fn peer_context(&self) -> PeerContext {
        PeerContext {
            session_id: self.session_id.clone(),
            bridge: self.bridge.clone(),
            ice_servers: self.ice_servers.clone(),
            sig_sender: self.signaling_sender.clone(),
            source_arc: self.source.clone(),
            tokio_handle: self.tokio_handle.clone(),
            input_worker: self.input_worker.clone(),
            dispatcher_slot: self.input_dispatcher.clone(),
        }
    }

    /// Links a peer's incoming tracks: the source's consumers (the browser microphone) first,
    /// then the drain for anything else. An unlinked webrtcbin source pad stops the shared
    /// RTP transport, video included.
    async fn attach_peer_consumers(&self, webrtc: &gstreamer::Element) -> Result<(), String> {
        if let Err(e) = self.source.lock().await.on_peer_created(webrtc) {
            warn!(sessionId = %self.session_id, "Source on_peer_created error: {}", e);
        }
        // The phone camera before the generic drain, so its track is never drained unasked.
        let camera = self.camera.lock().unwrap().clone();
        if let Some(camera) = camera { camera.attach(webrtc); }
        let Some(fallback_weak) = self.fallback.lock().unwrap().clone() else { return Ok(()) };
        let fallback_session = self.session_id.clone();
        webrtc.connect_pad_added(move |_, pad| {
            if pad.direction() != gstreamer::PadDirection::Src || pad.is_linked() { return; }
            if let Some(bin) = fallback_weak.upgrade() {
                if let Some(target) = bin.static_pad("sink") {
                    if target.is_linked() { return; }
                    if pad.link(&target).is_ok() {
                        warn!(sessionId = %fallback_session, caps = ?pad.current_caps(), "Draining incoming WebRTC track without a source-specific consumer");
                    }
                }
            }
        });
        Ok(())
    }

    /// Swaps the running pipeline's webrtcbin for a new one. Upstream buffers are dropped
    /// while the pads are relinked (an unlinked pad would stop capture with NOT_LINKED);
    /// sticky caps reach the new element with the first buffer after the link.
    async fn replace_peer(&self) -> Result<(), String> {
        let pipeline = self.pipeline.lock().await.clone().ok_or("no pipeline")?;
        let old = self.webrtcbin.lock().await.clone().ok_or("no webrtcbin")?;
        if let Some(worker) = self.input_worker.lock().unwrap().take() { worker.abort(); }
        let dispatcher = self.input_dispatcher.lock().unwrap().take();
        if let Some(dispatcher) = dispatcher { dispatcher.release_inputs().await; }
        let peer = self.peer_context();
        // A peer that left before answering still holds its inputs unlinked: link them first.
        let previous = self.pending_links.lock().unwrap().take();
        let (new, pending) = self.bridge.run_on_glib(move || {
            if let Some(previous) = previous { previous.complete()?; }
            swap_webrtcbin(&pipeline, &old, &|w| peer.configure(w))
        })?;
        *self.pending_links.lock().unwrap() = Some(pending);
        *self.webrtcbin.lock().await = Some(new.clone());
        self.attach_peer_consumers(&new).await
    }

    /// Resolves when this session has to end after a fatal media error (shared daemon).
    pub fn fatal_signal(&self) -> Arc<tokio::sync::Notify> {
        self.fatal.clone()
    }

    pub async fn set_signaling_sender(&self, sender: mpsc::Sender<SignalingMessage>) {
        *self.signaling_sender.lock().await = Some(sender);
    }

    pub fn supports_dynamic_resize(&self) -> bool {
        self.capabilities.dynamic_resize
    }

    pub async fn initialize_pipeline(&self) -> Result<(), String> {
        info!(sessionId = %self.session_id, "Initializing GStreamer webrtcbin media pipeline");

        let initial_size = self.source.lock().await.picture_size().unwrap_or((1280, 720));
        let default_target = self.initial_display_target.clone().unwrap_or(DisplayTarget {
            width: initial_size.0 as u32,
            height: initial_size.1 as u32,
            dpr: 1.0,
        });

        // 1. Build complete pipeline description from the stream source
        let pipeline_desc = {
            let mut src = self.source.lock().await;
            src.build_pipeline_desc(&self.session_id, &default_target)
                .map_err(|e| format!("Failed to build pipeline description: {}", e))?
        };

        info!(sessionId = %self.session_id, pipeline = %pipeline_desc, "Assembling GStreamer pipeline");

        let session_id = self.session_id.clone();
        let bridge = self.bridge.clone();
        let peer = self.peer_context();

        let (pipeline, webrtcbin, bus_watch) = bridge.clone().run_on_glib(move || -> Result<(gstreamer::Pipeline, gstreamer::Element, Option<gstreamer::bus::BusWatchGuard>), String> {
            let _ = gstreamer::init();

            let bin = gstreamer::parse::launch(&pipeline_desc)
                .map_err(|e| format!("Failed to parse GStreamer pipeline description: {}", e))?;

            let pipeline = bin
                .dynamic_cast::<gstreamer::Pipeline>()
                .map_err(|_| "Constructed GStreamer element is not a Pipeline".to_string())?;

            pipeline.set_property("name", &format!("stream-{}", session_id));

            let webrtcbin = pipeline
                .by_name("webrtc")
                .ok_or_else(|| "webrtcbin element (name=webrtc) not found in constructed pipeline".to_string())?;

            peer.configure(&webrtcbin)?;

            // GStreamer Pipeline Bus Monitor for live debugging
            let bus_watch = if let Some(bus) = pipeline.bus() {
                let s_id_bus = session_id.clone();
                let latency_of = pipeline.downgrade();
                let watch = bus.add_watch(move |_bus, msg| {
                    use gstreamer::MessageView;
                    match msg.view() {
                        MessageView::Error(err) if err.src().map(|s| s.path_string().contains("GstSctpEnc")).unwrap_or(false) => {
                            // A browser that left takes its data channels with it: expected on
                            // every reload, not a pipeline fault.
                            warn!(sessionId = %s_id_bus, error = %err.error(), "A departed browser's data channel closed");
                        }
                        MessageView::Error(err) => {
                            error!(
                                sessionId = %s_id_bus,
                                src = ?err.src().map(|s| s.path_string()),
                                error = %err.error(),
                                debug = ?err.debug(),
                                "GStreamer pipeline element error"
                            );
                        }
                        MessageView::Warning(warn) => {
                            warn!(
                                sessionId = %s_id_bus,
                                src = ?warn.src().map(|s| s.path_string()),
                                warning = %warn.error(),
                                debug = ?warn.debug(),
                                "GStreamer pipeline element warning"
                            );
                        }
                        // Elements that join a playing pipeline (each browser's transport does) learn the
                        // pipeline's latency only from here. Without it their RTP session can date
                        // no packet and sends no RTCP at all: a phone camera is never asked for a
                        // keyframe and stays without a picture (2026-12-23).
                        MessageView::Latency(_) => {
                            if let Some(pipeline) = latency_of.upgrade() {
                                if let Err(e) = pipeline.recalculate_latency() {
                                    warn!(sessionId = %s_id_bus, error = %e, "Could not set the pipeline's latency");
                                }
                            }
                        }
                        MessageView::StateChanged(sc) => {
                            if sc.src().map(|s| s == _bus.upcast_ref::<gstreamer::Object>()).unwrap_or(false) {
                                debug!(
                                    sessionId = %s_id_bus,
                                    old = ?sc.old(),
                                    current = ?sc.current(),
                                    pending = ?sc.pending(),
                                    "Pipeline state changed"
                                );
                            }
                        }
                        _ => {}
                    }
                    glib::ControlFlow::Continue
                }).map_err(|e| format!("Failed to add pipeline bus watch: {}", e))?;
                Some(watch)
            } else {
                None
            };

            // Start pipeline in READY state to allow clean SDP offer/answer negotiation without premature caps lock-in
            info!(sessionId = %session_id, "Setting GStreamer pipeline to READY");
            if let Err(e) = pipeline.set_state(gstreamer::State::Ready) {
                if let Some(bus) = pipeline.bus() {
                    while let Some(msg) = bus.pop() {
                        use gstreamer::MessageView;
                        if let MessageView::Error(err) = msg.view() {
                            error!(
                                sessionId = %session_id,
                                src = ?err.src().map(|s| s.path_string()),
                                error = %err.error(),
                                debug = ?err.debug(),
                                "GStreamer element error during set_state(Ready)"
                            );
                        }
                    }
                }
                return Err(format!("Failed to set pipeline state to Ready: {}", e));
            }

            Ok((pipeline, webrtcbin, bus_watch))
        })?;

        *self.pipeline.lock().await = Some(pipeline.clone());
        *self.webrtcbin.lock().await = Some(webrtcbin);
        *self.bus_watch.lock().await = bus_watch;

        {
            let mut src = self.source.lock().await;
            if let Err(e) = src.on_pipeline_created(&pipeline) {
                warn!(sessionId = %self.session_id, "Source on_pipeline_created error: {}", e);
            }
        }

        let source_type = self.source.lock().await.source_type().to_string();
        if crate::camera::ingress_supported(&source_type) {
            if let Some(consent) = crate::camera::SocketConsent::for_session() {
                *self.camera.lock().unwrap() = Some(crate::camera::CameraIngress::new(
                    self.session_id.clone(), &pipeline, Arc::new(consent),
                    crate::camera::pipewire_camera_sink(&self.session_id),
                    self.signaling_sender.clone(), self.tokio_handle.clone(),
                ));
            }
        }

        // Every negotiated incoming track must have a consumer. An unlinked
        // webrtcbin source pad propagates NOT_LINKED through the shared RTP
        // transport and can stop video as well as audio. Source-specific mic
        // handlers are registered above; this final handler safely drains any
        // unsupported/unrecognised incoming track without blocking the peer.
        {
            let fallback = gstreamer::parse::bin_from_description(
                "queue max-size-buffers=2 leaky=downstream ! fakesink sync=false async=false", true,
            ).map_err(|e| format!("Failed to create incoming-media fallback: {e}"))?;
            pipeline.add(&fallback).map_err(|e| format!("Failed to add incoming-media fallback: {e}"))?;
            *self.fallback.lock().unwrap() = Some(fallback.downgrade());
            fallback.sync_state_with_parent().map_err(|e| format!("Failed to synchronize incoming-media fallback: {e}"))?;
        }

        let webrtc = self.webrtcbin.lock().await.clone().ok_or("webrtcbin missing after initialization")?;
        self.attach_peer_consumers(&webrtc).await?;

        info!(sessionId = %self.session_id, "GStreamer media pipeline initialized in READY state");
        Ok(())
    }

    pub async fn handle_sdp_offer(&self, offer_sdp: String) -> Result<(), String> {
        info!(sessionId = %self.session_id, "Processing SDP offer from browser");
        self.ensure_fresh_peer(&offer_sdp).await?;

        let webrtc_opt = self.webrtcbin.lock().await.clone();
        let pipeline_opt = self.pipeline.lock().await.clone();
        let sig_sender = self.signaling_sender.clone();
        let session_id = self.session_id.clone();
        let tokio_handle = self.tokio_handle.clone();
        let pending_links = self.pending_links.clone();
        let fatal = self.fatal.clone();
        let source = self.source.clone();

        let (webrtcbin, pipeline) = match (webrtc_opt, pipeline_opt) {
            (Some(w), Some(p)) => (w, p),
            _ => return Err("WebRTC pipeline not initialized".to_string()),
        };

        self.bridge.run_on_glib(move || -> Result<(), String> {
            let sdp = gstreamer_sdp::SDPMessage::parse_buffer(offer_sdp.as_bytes())
                .map_err(|e| format!("Failed to parse SDP offer: {:?}", e))?;

            let remote_desc = gstreamer_webrtc::WebRTCSessionDescription::new(
                gstreamer_webrtc::WebRTCSDPType::Offer,
                sdp,
            );

            configure_audio_payload(&pipeline, &offer_sdp);

            match configure_video_payload(&pipeline, &webrtcbin, &offer_sdp) {
                Some(pt) => info!(sessionId = %session_id, pt, "Configured the video payload type from the browser offer"),
                None => warn!(sessionId = %session_id, "The browser offers no payload type for this session's video codec"),
            }

            // WebRTC requires the remote description to be committed before
            // creating an answer. This matters on the second negotiation when
            // the browser changes the audio transceiver to sendrecv for mic
            // forwarding; racing create-answer here produced an answer for the
            // old recvonly state and silently discarded the microphone track.
            let w_bin = webrtcbin.clone();
            let p_bin = pipeline.clone();
            let s_id_answer = session_id.clone();
            let sender_slot = sig_sender.clone();
            let th_answer = tokio_handle.clone();

            let pending_links = pending_links.clone();
            let answer_promise = gstreamer::Promise::with_change_func(move |reply| {
                if let Ok(Some(reply_structure)) = reply {
                    if let Ok(answer) = reply_structure.get::<gstreamer_webrtc::WebRTCSessionDescription>("answer") {
                        let answer_sdp = answer.sdp().as_text().unwrap_or_default();
                        info!(sessionId = %s_id_answer, "Generated SDP answer from webrtcbin");
                        debug!(sessionId = %s_id_answer, answer = %answer_sdp, "SDP answer text");

                        // Set local description
                        let set_local_promise = gstreamer::Promise::new();
                        w_bin.emit_by_name::<()>("set-local-description", &[&answer, &set_local_promise]);
                        let pending = pending_links.lock().unwrap().take();
                        if let Some(pending) = pending {
                            match pending.complete() {
                                Ok(()) => info!(sessionId = %s_id_answer, "Replacement peer answered; media linked to it"),
                                Err(e) => error!(sessionId = %s_id_answer, error = %e, "Could not link media to the replacement peer"),
                            }
                        }

                        // Transmit answer over WebSocket signaling safely via Tokio handle
                        let slot = sender_slot.clone();
                        th_answer.spawn(async move {
                            if let Some(tx) = slot.lock().await.as_ref() {
                                let msg = SignalingMessage::Answer { sdp: answer_sdp };
                                if let Err(e) = tx.send(msg).await {
                                    error!("Failed to queue SDP answer to signaling: {}", e);
                                } else {
                                    debug!("SDP answer dispatched to signaling queue");
                                }
                            }
                        });

                        // Then start capture, off the GLib thread and bounded (2026-12-04). It used
                        // to run here synchronously before the answer was sent: a stalled source
                        // held the GLib thread and the answer for 30 s and the viewer sat in
                        // "negotiating media" with no error. Now a source that cannot start
                        // within START_TIMEOUT is reported to the viewer and the worker exits
                        // for a fresh one (systemd restarts it with backoff).
                        let p_play = p_bin.clone();
                        let s_id_play = s_id_answer.clone();
                        let slot_play = sender_slot.clone();
                        let fatal_play = fatal.clone();
                        let source_play = source.clone();
                        th_answer.spawn(async move {
                            let pipeline = p_play.clone();
                            let started = tokio::time::timeout(START_TIMEOUT, tokio::task::spawn_blocking(move || {
                                // A source that cannot open blocks here and then fails; an async
                                // change that completes once the peer connects is fine.
                                pipeline.set_state(gstreamer::State::Playing).map(|_| ()).map_err(|e| e.to_string())
                            })).await;
                            let failure = match started {
                                Ok(Ok(Ok(()))) => None,
                                Ok(Ok(Err(e))) => Some(e),
                                Ok(Err(e)) => Some(format!("start task failed: {e}")),
                                Err(_) => Some(format!("capture did not start within {} s", START_TIMEOUT.as_secs())),
                            };
                            if let Some(reason) = failure {
                                error!(sessionId = %s_id_play, reason = %reason, "Media could not start; reporting to the viewer and exiting for a fresh worker");
                                if let Some(tx) = slot_play.lock().await.as_ref() {
                                    let _ = tx.send(SignalingMessage::MediaFailed { reason }).await;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                                end_session(&fatal_play, EXIT_MEDIA_FAILED);
                            }
                            info!(sessionId = %s_id_play, "GStreamer media pipeline transitioned to PLAYING state");
                            ask_for_picture(source_play, p_play.clone(), s_id_play.clone()).await;
                            for delay in [50u64, 250] {
                                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                                if let Some(videoenc) = p_play.by_name("videoenc") {
                                    let event = gstreamer_video::UpstreamForceKeyUnitEvent::builder().all_headers(true).build();
                                    if videoenc.send_event(event) {
                                        debug!(sessionId = %s_id_play, "Dispatched VideoForceKeyUnit event to videoenc");
                                    }
                                }
                            }
                        });
                    }
                }
            });

            let w_answer = webrtcbin.clone();
            let s_id_desc = session_id.clone();
            let remote_promise = gstreamer::Promise::with_change_func(move |reply| {
                match reply {
                    Ok(_) => {
                        info!(sessionId = %s_id_desc, "Remote SDP offer accepted by webrtcbin");
                        w_answer.emit_by_name::<()>(
                            "create-answer",
                            &[&None::<gstreamer::Structure>, &answer_promise],
                        );
                    }
                    Err(error) => {
                        error!(sessionId = %s_id_desc, error = ?error, "Failed to apply remote SDP offer");
                    }
                }
            });

            webrtcbin.emit_by_name::<()>("set-remote-description", &[&remote_desc, &remote_promise]);
            Ok(())
        })?;

        Ok(())
    }

    /// `source_size` is the size of the captured picture (`StreamSource::picture_size`).
    pub async fn apply_display_target(&self, target: &DisplayTarget, source_size: Option<(i32, i32)>) -> Result<(), String> {
        *self.display_target.lock().await = Some(target.clone());
        let pipeline_opt = self.pipeline.lock().await.clone();
        if let Some(pipeline) = pipeline_opt {
            let (width, height) = crate::source::geometry::fit_display_target(target, source_size);
            // SPICE VM path: a named software videoscale drives the encode size.
            // It is software, so it renegotiates a live caps change cleanly --
            // resize it to the browser's device-pixel viewport for a 1:1,
            // full-resolution image (no 720p cap, correct cursor mapping).
            let sw_size = crate::source::geometry::stream_output_size(target);
            let fps = 30i32;
            // Bitrate tracks the larger of the two candidate encode sizes.
            let (bw, bh) = sw_size;
            let bitrate = ((bw.max(width) as f64) * (bh.max(height) as f64) * (fps as f64) * 0.085) as i32;
            let bitrate = bitrate.clamp(650_000, 12_000_000);
            let session_id = self.session_id.clone();
            let dynamic_resize = self.capabilities.dynamic_resize;
            let display_config = if dynamic_resize {
                (width, height, bitrate, true)
            } else {
                (sw_size.0, sw_size.1, bitrate, false)
            };
            {
                let mut previous = self.last_display_config.lock().await;
                if previous.as_ref() == Some(&display_config) {
                    debug!(sessionId = %session_id, "Ignoring duplicate display target configuration");
                    return Ok(());
                }
                *previous = Some(display_config);
            }

            debug!(sessionId = %session_id, width, height, bitrate, dynamic_resize, "Applying live display target caps renegotiation");

            self.bridge.run_on_glib_async(move || {
                if let Some(swcaps) = pipeline.by_name("swcaps") {
                    let (sw_w, sw_h) = sw_size;
                    let mut caps = swcaps.property::<gstreamer::Caps>("caps");
                    if let Some(structure) = caps.make_mut().structure_mut(0) {
                        structure.set("width", sw_w);
                        structure.set("height", sw_h);
                    }
                    swcaps.set_property("caps", &caps);
                    if let Some(src_pad) = swcaps.static_pad("src") {
                        let _ = src_pad.send_event(gstreamer::event::Reconfigure::new());
                    }
                    debug!(sessionId = %session_id, sw_w, sw_h, "Resized software videoscale for SPICE stream");
                }

                if dynamic_resize {
                    if let Some(capsfilter) = pipeline.by_name("videocaps") {
                        // Preserve negotiated memory features and pixel format:
                        // replacing VA caps with system-memory caps forces a download.
                        let mut caps = capsfilter.property::<gstreamer::Caps>("caps");
                        if let Some(structure) = caps.make_mut().structure_mut(0) {
                            structure.set("width", width);
                            structure.set("height", height);
                            structure.set("pixel-aspect-ratio", gstreamer::Fraction::new(1, 1));
                        }

                        capsfilter.set_property("caps", &caps);
                        if let Some(src_pad) = capsfilter.static_pad("src") {
                            let _ = src_pad.send_event(gstreamer::event::Reconfigure::new());
                            debug!(sessionId = %session_id, "Sent Reconfigure event to videocaps src pad");
                        }
                    }
                }

                if let Some(encoder) = pipeline.by_name("videoenc") {
                    if encoder.find_property("target-bitrate").is_some() {
                        encoder.set_property("target-bitrate", bitrate);
                    } else if encoder.find_property("bitrate").is_some() {
                        let value = if encoder.factory().map(|f| f.name() == "openh264enc").unwrap_or(false) {
                            bitrate as u32
                        } else {
                            ((bitrate / 1000) as u32).max(500)
                        };
                        encoder.set_property("bitrate", value);
                    }

                    if encoder.find_property("keyframe-max-dist").is_some() {
                        encoder.set_property("keyframe-max-dist", fps * 2);
                    } else if encoder.find_property("key-int-max").is_some() {
                        encoder.set_property("key-int-max", (fps * 2) as u32);
                    }
                    debug!(sessionId = %session_id, bitrate, "Updated videoenc target bitrate and keyframe distance");
                    let event = gstreamer_video::UpstreamForceKeyUnitEvent::builder()
                        .all_headers(true)
                        .build();
                    let _ = encoder.send_event(event);
                }
            }).await.map_err(|error| format!("GLib display update cancelled: {error}"))?;
        }
        Ok(())
    }

    /// Request an immediate independently decodable frame. Browsers use this
    /// after a tab resumes or when their decoder detects a render stall.
    pub async fn request_keyframe(&self) -> Result<(), String> {
        if self.video_pause.is_paused() { return Ok(()); } // resuming starts with one
        let pipeline = self.pipeline.lock().await.clone();
        let Some(pipeline) = pipeline else {
            return Err("WebRTC pipeline is not initialized".to_string());
        };
        let session_id = self.session_id.clone();
        self.bridge.run_on_glib_async(move || {
            let Some(encoder) = pipeline.by_name("videoenc") else {
                return false;
            };
            let event = gstreamer_video::UpstreamForceKeyUnitEvent::builder()
                .all_headers(true)
                .build();
            encoder.send_event(event)
        }).await.map_err(|error| format!("GLib keyframe request cancelled: {error}"))?
            .then_some(())
            .ok_or_else(|| {
                format!("Video encoder rejected keyframe request for session {session_id}")
            })
    }

    pub async fn add_remote_ice_candidate(
        &self,
        candidate: String,
        sdp_m_line_index: Option<u32>,
        _sdp_mid: Option<String>,
    ) -> Result<(), String> {
        let webrtc_opt = self.webrtcbin.lock().await.clone();
        if let Some(webrtcbin) = webrtc_opt {
            let mline = sdp_m_line_index.unwrap_or(0);
            debug!(sessionId = %self.session_id, mline, candidate = %candidate, "Adding remote ICE candidate to webrtcbin");
            self.bridge.run_on_glib(move || {
                let _ = webrtcbin.emit_by_name::<()>("add-ice-candidate", &[&mline, &candidate]);
            });
        }
        Ok(())
    }

    /// Stops or starts the video of this session: capture and encoder, while everything else goes on.
    pub async fn pause_video(&self, paused: bool) -> Result<(), String> {
        let pipeline = self.pipeline.lock().await.clone().ok_or("the pipeline is not initialized")?;
        let pause = self.video_pause.clone();
        // A source that is starting holds its state for seconds: not on the GLib thread.
        let changed = pipeline.clone();
        tokio::task::spawn_blocking(move || pause.set(&changed, paused)).await.map_err(|e| e.to_string())??;
        if !paused {
            tokio::spawn(ask_for_picture(self.source.clone(), pipeline, self.session_id.clone()));
        }
        Ok(())
    }

    /// Shows another view of the desktop in the running stream: the connection, the sound and the
    /// numbering of the video go on, and the first new picture is a keyframe. An error before the video
    /// was touched leaves the old view (`false`); after it, the session cannot go on (`true`).
    pub async fn show(&self, view: View) -> Result<(), (CaptureError, bool)> {
        let next = Captures::open(view).await.map_err(|e| (e, false))?;
        let broken = |e: String| (CaptureError::Failed(e), true);
        let pipeline = self.pipeline.lock().await.clone().ok_or((CaptureError::Failed("no pipeline".into()), false))?;
        let paused = self.video_pause.is_paused();
        if !paused {
            self.pause_video(true).await.map_err(broken)?;
        }
        let (element, last, size) = {
            let mut source = self.source.lock().await;
            let (element, last) = source.show(next).map_err(|e| broken(e.to_string()))?;
            (element, last, source.picture_size())
        };
        let pause = self.video_pause.clone();
        tokio::task::spawn_blocking(move || {
            let replaced = pause.replace_source(&pipeline, element);
            drop(last);
            replaced
        }).await.map_err(|e| broken(e.to_string()))?.map_err(broken)?;
        let (width, height) = size.unwrap_or((1280, 720));
        let target = self.display_target.lock().await.clone()
            .unwrap_or(DisplayTarget { width: width as u32, height: height as u32, dpr: 1.0 });
        self.apply_display_target(&target, size).await.map_err(broken)?;
        if !paused {
            self.pause_video(false).await.map_err(broken)?;
        }
        Ok(())
    }

    /// The phone started its camera (signal `camera-start`, with the phone's name when it has one).
    pub async fn start_camera(&self, phone_name: Option<&str>) {
        let camera = self.camera.lock().unwrap().clone();
        if let Some(camera) = camera { camera.start(phone_name).await; }
    }

    /// The phone stopped its camera (signal `camera-stop`).
    pub fn stop_camera(&self) {
        let camera = self.camera.lock().unwrap().clone();
        if let Some(camera) = camera { camera.stop(); }
    }

    /// Signaling says that the viewer went away; a phone that is switched off closes nothing itself. Only a
    /// doubt: the peer counts as there while something comes from it.
    pub async fn viewer_left(&self) {
        if let Some(webrtc) = self.webrtcbin.lock().await.as_ref() { VIEWER.doubt(peer_key(webrtc)); }
    }

    pub async fn teardown(&self) {
        info!(sessionId = %self.session_id, "Tearing down WebRtcTransport");
        if let Some(camera) = self.camera.lock().unwrap().take() { camera.shutdown(); }
        if let Some(worker) = self.input_worker.lock().unwrap().take() { worker.abort(); }
        let dispatcher = self.input_dispatcher.lock().unwrap().take();
        if let Some(dispatcher) = dispatcher { dispatcher.release_inputs().await; }
        let pipeline = self.pipeline.lock().await.take();
        let bus_watch = self.bus_watch.lock().await.take();
        let webrtcbin = self.webrtcbin.lock().await.take();
        let pause = self.video_pause.clone();
        self.bridge.run_on_glib(move || {
            drop(bus_watch);
            if let Some(pipe) = pipeline {
                pause.release();
                let _ = pipe.set_state(gstreamer::State::Null);
            }
            drop(webrtcbin);
        });
    }
}

/// Tells one peer's webrtcbin from another's (session/viewer.rs).
fn peer_key(webrtcbin: &gstreamer::Element) -> usize { webrtcbin.as_ptr() as usize }

/// A capture that just started gets only what changes from now on: ask for a full picture until one
/// comes. A request made before the compositor knows of the capture is lost, and nothing tells when
/// that is.
async fn ask_for_picture(source: Arc<Mutex<Box<dyn StreamSource>>>, pipeline: gstreamer::Pipeline, session_id: String) {
    let display = source.lock().await.captured_display();
    let capture = pipeline.by_name("videosrc").and_then(|element| element.static_pad("src"));
    let (Some(display), Some(capture)) = (display, capture) else { return };
    let (came, mut picture) = mpsc::channel::<()>(1);
    let probe = capture.add_probe(gstreamer::PadProbeType::BUFFER, move |_, _| {
        let _ = came.try_send(());
        gstreamer::PadProbeReturn::Ok
    });
    for _ in 0..PICTURE_TRIES {
        if let Err(error) = crate::source::repaint::repaint(&display).await {
            warn!(sessionId = %session_id, %error, "Could not ask the desktop for a full picture; a still screen shows once something moves");
            break;
        }
        if tokio::time::timeout(PICTURE_WAIT, picture.recv()).await.is_ok() {
            break;
        }
    }
    if let Some(probe) = probe {
        capture.remove_probe(probe);
    }
}

/// How long one request for a full picture may take, and how many are made: 5 s in all.
const PICTURE_WAIT: std::time::Duration = std::time::Duration::from_millis(250);
const PICTURE_TRIES: usize = 20;

/// Ends a session after a fatal media error. A per-session worker exits so systemd starts a
/// fresh one; the shared daemon ends only this session (its signaling loop returns, the session
/// tears down, and a reconnect recreates it) instead of every session it serves.
pub(crate) fn end_session(fatal: &tokio::sync::Notify, exit_code: i32) {
    if crate::runtime::standalone_session() {
        std::process::exit(exit_code);
    }
    fatal.notify_one();
}

/// Upstream pads of a replacement peer, linked only after its answer is set.
pub(crate) struct PendingLinks(Vec<(gstreamer::Pad, Option<gstreamer::PadProbeId>, gstreamer::Pad)>);

impl PendingLinks {
    /// Links upstream to the new webrtcbin and lets buffers through. The sticky caps are
    /// re-sent on link, so media starts with the next buffer.
    fn complete(self) -> Result<(), String> {
        let mut result = Ok(());
        for (upstream, probe, sink) in self.0 {
            if let Err(e) = upstream.link(&sink) {
                result = Err(format!("link {} to webrtcbin: {e:?}", upstream.name()));
            }
            if let Some(probe) = probe { upstream.remove_probe(probe); }
        }
        result
    }
}

/// Replaces `old` in the running `pipeline` with a new webrtcbin wired by `configure`, keeping
/// everything upstream running. Runs on the GLib thread.
///
/// The new peer must be answered before media reaches it. webrtcbin matches an offer's m-line
/// to a transceiver by intersecting the full offer caps with the caps the pad has received;
/// live H264 caps carry the encoder's exact profile-level-id (High on VA encoders), which
/// matched none of the browser's entries, so webrtcbin answered on a new receive-only
/// transceiver and video was never sent (2026-12-04; gstwebrtcbin.c 1.28, the "compatible
/// unassociated transceivers" step). The first peer works because it is answered in READY,
/// before caps flow. So the sink pads stay unlinked, with buffers dropped upstream, and the
/// transceiver offers the capsfilter's generic caps until `PendingLinks::complete`.
fn swap_webrtcbin(
    pipeline: &gstreamer::Pipeline,
    old: &gstreamer::Element,
    configure: &dyn Fn(&gstreamer::Element) -> Result<(), String>,
) -> Result<(gstreamer::Element, PendingLinks), String> {
    let mut sinks = old.sink_pads();
    sinks.sort_by_key(|p| p.name().trim_start_matches("sink_").parse::<u32>().unwrap_or(u32::MAX));
    let upstream: Vec<gstreamer::Pad> = sinks.iter().filter_map(|p| p.peer()).collect();
    // An input-only session has no media at all; one with media must have it linked.
    if upstream.is_empty() && !sinks.is_empty() { return Err("webrtcbin has no linked inputs".into()); }
    let probes: Vec<Option<gstreamer::PadProbeId>> = upstream.iter().map(|pad| {
        pad.add_probe(gstreamer::PadProbeType::BUFFER | gstreamer::PadProbeType::BUFFER_LIST,
            |_, _| gstreamer::PadProbeReturn::Drop)
    }).collect();
    let built = (|| -> Result<(gstreamer::Element, Vec<gstreamer::Pad>), String> {
        for pad in &upstream {
            if let Some(peer_pad) = pad.peer() { let _ = pad.unlink(&peer_pad); }
        }
        let _ = old.set_state(gstreamer::State::Null);
        pipeline.remove(old).map_err(|e| format!("remove old webrtcbin: {e}"))?;
        let new = gstreamer::ElementFactory::make("webrtcbin").name("webrtc")
            .property_from_str("bundle-policy", "max-bundle")
            .build().map_err(|e| format!("create webrtcbin: {e}"))?;
        configure(&new)?;
        pipeline.add(&new).map_err(|e| format!("add webrtcbin: {e}"))?;
        let template = new.pad_template("sink_%u").ok_or("webrtcbin has no sink template")?;
        let mut new_sinks = Vec::new();
        for pad in &upstream {
            let caps = generic_caps(pad);
            let sink = new.request_pad(&template, None, Some(&caps)).ok_or("webrtcbin refused a sink pad")?;
            let transceiver = sink.property::<gstreamer_webrtc::WebRTCRTPTransceiver>("transceiver");
            transceiver.set_property("codec-preferences", &caps);
            new_sinks.push(sink);
        }
        new.sync_state_with_parent().map_err(|e| format!("start webrtcbin: {e}"))?;
        Ok((new, new_sinks))
    })();
    match built {
        Ok((new, new_sinks)) => Ok((new, PendingLinks(
            upstream.into_iter().zip(probes).zip(new_sinks).map(|((u, p), s)| (u, p, s)).collect()))),
        Err(e) => {
            for (pad, probe) in upstream.iter().zip(probes) { if let Some(probe) = probe { pad.remove_probe(probe); } }
            Err(e)
        }
    }
}

/// Links a browser peer's incoming audio track (the remote microphone) to `consumer`'s sink
/// pad. Shared by every source and run for each peer, the first and every replacement.
pub(crate) fn link_incoming_microphone(webrtc: &gstreamer::Element, consumer: glib::WeakRef<gstreamer::Bin>, session_id: String) {
    link_incoming_microphone_then(webrtc, consumer, session_id, std::sync::Arc::new(|| {}));
}

/// `link_incoming_microphone`, calling `on_linked` each time a browser microphone track is
/// actually linked. A peer that sends no microphone never calls it: the remote session selects
/// its microphone relay as the desktop's default source only then, so a viewer without a
/// microphone does not leave the desktop (wake word, voice) listening to silence (2026-12-08).
pub(crate) fn link_incoming_microphone_then(
    webrtc: &gstreamer::Element,
    consumer: glib::WeakRef<gstreamer::Bin>,
    session_id: String,
    on_linked: std::sync::Arc<dyn Fn() + Send + Sync>,
) {
    webrtc.connect_pad_added(move |_, pad| {
        if pad.direction() != gstreamer::PadDirection::Src || pad.is_linked() { return; }
        let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
        let is_audio = caps.structure(0).and_then(|s| s.get::<&str>("media").ok()) == Some("audio");
        if !is_audio { return; }
        let Some(bin) = consumer.upgrade() else { return };
        let Some(target) = bin.static_pad("sink") else { return };
        if target.is_linked() { return; }
        match pad.link(&target) {
            Ok(_) => {
                info!(sessionId = %session_id, "Browser microphone linked");
                on_linked();
            }
            Err(e) => error!(sessionId = %session_id, error = ?e, "Failed to link browser microphone"),
        }
    });
}

/// The caps an upstream pad was declared with in the pipeline description (its capsfilter),
/// not the live stream's: what the first peer was answered with.
fn generic_caps(pad: &gstreamer::Pad) -> gstreamer::Caps {
    pad.parent_element()
        .filter(|e| e.factory().map(|f| f.name() == "capsfilter").unwrap_or(false))
        .and_then(|e| e.property::<Option<gstreamer::Caps>>("caps"))
        .unwrap_or_else(|| pad.query_caps(None))
}

/// What a browser peer's webrtcbin is wired to. Built on the Tokio side, used on the GLib thread
/// for the first peer and for every peer that replaces it (2026-12-04).
#[derive(Clone)]
struct PeerContext {
    session_id: String,
    bridge: GlibBridge,
    ice_servers: Vec<IceServerConfig>,
    sig_sender: Arc<Mutex<Option<mpsc::Sender<SignalingMessage>>>>,
    source_arc: Arc<Mutex<Box<dyn StreamSource>>>,
    tokio_handle: tokio::runtime::Handle,
    input_worker: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    dispatcher_slot: Arc<std::sync::Mutex<Option<Arc<crate::webrtc::data_channel::DataChannelDispatcher>>>>,
}

impl PeerContext {
    /// State logging, ICE servers, local candidates, data channels and input.
    fn configure(&self, webrtcbin: &gstreamer::Element) -> Result<(), String> {
        let session_id = self.session_id.clone();
        let bridge = self.bridge.clone();
        let ice_servers = self.ice_servers.clone();
        let sig_sender = self.sig_sender.clone();
        let source_arc = self.source_arc.clone();
        let tokio_handle = self.tokio_handle.clone();
        let input_worker = self.input_worker.clone();
        let dispatcher_slot = self.dispatcher_slot.clone();

                let state_session = session_id.clone();
                webrtcbin.connect_notify(Some("ice-connection-state"), move |element, _| {
                    let state = element.property::<gstreamer_webrtc::WebRTCICEConnectionState>("ice-connection-state");
                    info!(sessionId = %state_session, ?state, "WebRTC ICE connection state changed");
                });
                let state_session = session_id.clone();
                webrtcbin.connect_notify(Some("connection-state"), move |element, _| {
                    let state = element.property::<gstreamer_webrtc::WebRTCPeerConnectionState>("connection-state");
                    info!(sessionId = %state_session, ?state, "WebRTC peer connection state changed");
                    use gstreamer_webrtc::WebRTCPeerConnectionState as State;
                    match state {
                        State::Connected => VIEWER.arrived(peer_key(element)),
                        State::Disconnected | State::Failed | State::Closed => VIEWER.left(peer_key(element)),
                        _ => {}
                    }
                });

                // Everything the peer sends comes in here: its reports about the picture, its data channels.
                let peer = peer_key(webrtcbin);
                webrtcbin.connect("deep-element-added", false, move |args| {
                    let element = args.get(2)?.get::<gstreamer::Element>().ok()?;
                    if element.factory()?.name() == "nicesrc" {
                        element.static_pad("src")?.add_probe(gstreamer::PadProbeType::BUFFER | gstreamer::PadProbeType::BUFFER_LIST, move |_, _| {
                            VIEWER.heard(peer);
                            gstreamer::PadProbeReturn::Ok
                        });
                    }
                    None
                });

                // Configure STUN/TURN ICE servers
                for server in &ice_servers {
                    for url in &server.urls {
                        if url.starts_with("stun:") {
                            let uri = ice_server_uri(url, None, None)?;
                            debug!(sessionId = %session_id, "Configuring STUN server on webrtcbin");
                            webrtcbin.set_property("stun-server", &uri);
                        } else if url.starts_with("turn:") || url.starts_with("turns:") {
                            let turn_uri = ice_server_uri(url, server.username.as_deref(), server.credential.as_deref())?;
                            debug!(sessionId = %session_id, "Configuring TURN server on webrtcbin");
                            if !webrtcbin.emit_by_name::<bool>("add-turn-server", &[&turn_uri]) {
                                return Err("GStreamer rejected configured TURN server".into());
                            }
                        }
                    }
                }

                // Hook on-ice-candidate
                let s_id_ice = session_id.clone();
                let sender_slot_ice = sig_sender.clone();
                let th_ice = tokio_handle.clone();

                webrtcbin.connect("on-ice-candidate", false, move |args| {
                    let mline_idx = args[1].get::<u32>().unwrap_or(0);
                    let candidate = args[2].get::<String>().unwrap_or_default();
                    debug!(sessionId = %s_id_ice, mline_idx, candidate = %candidate, "Discovered local ICE candidate");

                    let slot = sender_slot_ice.clone();
                    th_ice.spawn(async move {
                        if let Some(tx) = slot.lock().await.as_ref() {
                            let msg = SignalingMessage::IceCandidate {
                                candidate: IceCandidateObject {
                                    candidate,
                                    sdp_m_line_index: Some(mline_idx),
                                    sdp_mid: None,
                                },
                            };
                            let _ = tx.send(msg).await;
                        }
                    });
                    None
                });

                // Hook on-data-channel
                let s_id_dc = session_id.clone();
                let dispatcher = Arc::new(crate::webrtc::data_channel::DataChannelDispatcher::new(
                    s_id_dc.clone(),
                    source_arc.clone(),
                ));
                *dispatcher_slot.lock().unwrap() = Some(dispatcher.clone());
                let bridge_dc = bridge.clone();
                let th_dc = tokio_handle.clone();
                let (input_tx, motion_tx, mut input_rx) = crate::webrtc::data_channel::input_mailbox();
                let input_dispatcher = dispatcher.clone();
                let input_bridge = bridge.clone();
                let input_session = session_id.clone();
                let worker = tokio_handle.spawn(async move {
                    while let Some((motion, text)) = input_rx.next().await {
                        if motion {
                            input_dispatcher.handle_pointer_message(&text).await;
                        } else if let Some(ack) = input_dispatcher.handle_input_message(&text).await {
                            input_bridge.send_data_channel(input_session.clone(), "appmage-input".into(), ack);
                        }
                    }
                });
                let worker_abort = worker.abort_handle();
                if let Some(previous) = input_worker.lock().unwrap().replace(worker) { previous.abort(); }

                let peer = peer_key(webrtcbin);
                webrtcbin.connect("on-data-channel", false, move |args| {
                    if let Ok(channel) = args[1].get::<gstreamer_webrtc::WebRTCDataChannel>() {
                        let label = channel.property::<String>("label");
                        info!(sessionId = %s_id_dc, label = %label, "Remote WebRTC DataChannel opened");

                        bridge_dc.register_data_channel(&s_id_dc, &label, channel.clone());

                        if label == "appmage-pointer" { dispatcher.pointer_channel_opened(); }
                        if label == "appmage-input" {
                            let abort = worker_abort.clone();
                            let dispatcher = dispatcher.clone();
                            let runtime = th_dc.clone();
                            channel.connect("on-close", false, move |_| {
                                abort.abort();
                                VIEWER.left(peer);
                                let dispatcher = dispatcher.clone();
                                runtime.spawn(async move { dispatcher.release_inputs().await; });
                                None
                            });
                        }

                        // Remote clipboard (crate::clipboard): the session's text clipboard goes to
                        // the browser when it changes, read once a second while this channel is open.
                        let clipboard_echo = std::sync::Arc::new(std::sync::Mutex::new(crate::clipboard::ClipboardEcho::default()));
                        if label == "appmage-clipboard" {
                            let dispatcher = dispatcher.clone();
                            let bridge = bridge_dc.clone();
                            let sid = s_id_dc.clone();
                            let echo = clipboard_echo.clone();
                            let monitor = th_dc.spawn(async move {
                                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(1));
                                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                                // What is on the clipboard when the viewer connects is not sent: only a
                                // copy made while connected.
                                let mut primed = false;
                                loop {
                                    ticker.tick().await;
                                    let Some(env) = dispatcher.clipboard_env().await else { continue; };
                                    let Some(text) = crate::clipboard::read(&env).await else { primed = true; continue; };
                                    let changed = echo.lock().map(|mut e| e.changed(&text)).unwrap_or(false);
                                    if !primed { primed = true; continue; }
                                    if changed {
                                        if let Some(message) = crate::clipboard::outgoing(&text) {
                                            debug!(sessionId = %sid, bytes = text.len(), "Session clipboard sent to the browser");
                                            bridge.send_data_channel(sid.clone(), "appmage-clipboard".into(), message);
                                        }
                                    }
                                }
                            });
                            let abort = monitor.abort_handle();
                            channel.connect("on-close", false, move |_| { abort.abort(); None });
                        }

                        let disp = dispatcher.clone();
                        let b = bridge_dc.clone();
                        let s = s_id_dc.clone();
                        let l = label.clone();
                        let clip_echo = clipboard_echo.clone();
                        let th = th_dc.clone();
                        let input_tx = input_tx.clone();
                        let motion_tx = motion_tx.clone();

                        channel.connect("on-message-string", false, move |msg_args| {
                            let text = msg_args[1].get::<String>().unwrap_or_default();
                            let d = disp.clone();
                            let bridge_ref = b.clone();
                            let sid = s.clone();
                            let channel_label = l.clone();
                            let clip_echo = clip_echo.clone();

                            if channel_label == "appmage-pointer" {
                                crate::webrtc::data_channel::queue_motion(&motion_tx, text);
                                return None;
                            }
                            if channel_label == "appmage-input" {
                                if text.len() > 8192 || input_tx.try_send(text).is_err() {
                                    warn!(sessionId = %sid, "Reliable input queue overloaded; closing channel for recovery");
                                    if let Ok(channel) = msg_args[0].get::<gstreamer_webrtc::WebRTCDataChannel>() {
                                        channel.close();
                                    }
                                }
                                return None;
                            }

                            th.spawn(async move {
                                match channel_label.as_str() {
                                    "appmage-auth" => {
                                        info!(sessionId = %sid, "Auth message received");
                                        if let Some(auth_resp) = d.handle_auth_message(&text).await {
                                            bridge_ref.send_data_channel(sid, "appmage-auth".to_string(), auth_resp);
                                        }
                                    }
                                    "appmage-clipboard" => {
                                        trace!(sessionId = %sid, "Clipboard message received");
                                        if let Some(set) = d.handle_clipboard_message(&text).await {
                                            if let Ok(mut echo) = clip_echo.lock() { echo.note(&set); }
                                        }
                                    }
                                    _ => {
                                        debug!(sessionId = %sid, channel = %channel_label, "Message on unhandled DataChannel");
                                    }
                                }
                            });
                            None
                        });
                    }
                    None
                });

        Ok(())
    }
}

/// Browser ICE URLs are RFC 7064/7065 URIs; GStreamer expects an authority
/// introduced by // and escaped userinfo, not username/password query fields.
/// Error messages deliberately never contain a URL or credentials.
fn ice_server_uri(url: &str, username: Option<&str>, credential: Option<&str>) -> Result<String, String> {
    let (scheme, rest) = url.split_once(':').ok_or("Invalid ICE server URL")?;
    if !matches!(scheme, "stun" | "turn" | "turns") {
        return Err("Unsupported ICE server scheme".into());
    }
    let authority = rest.strip_prefix("//").unwrap_or(rest);
    if authority.is_empty() || authority.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Invalid ICE server authority".into());
    }
    if scheme == "stun" { return Ok(format!("stun://{authority}")); }
    match (username, credential) {
        (Some(user), Some(password)) if !user.is_empty() && !password.is_empty() => {
            if authority.contains('@') { return Err("Ambiguous TURN credentials".into()); }
            Ok(format!("{scheme}://{}:{}@{authority}", escape_userinfo(user), escape_userinfo(password)))
        }
        (None, None) if authority.contains('@') => Ok(format!("{scheme}://{authority}")),
        _ => Err("TURN server requires username and credential".into()),
    }
}

fn escape_userinfo(value: &str) -> String {
    use std::fmt::Write;
    let mut escaped = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            escaped.push(byte as char);
        } else {
            let _ = write!(escaped, "%{byte:02X}");
        }
    }
    escaped
}

#[cfg(test)]
mod ice_tests {
    use super::*;

    #[test]
    fn browser_ice_urls_preserve_ipv6_and_transport_and_escape_temporary_credentials() {
        assert_eq!(ice_server_uri("stun:stun.example:3478", None, None).unwrap(), "stun://stun.example:3478");
        assert_eq!(ice_server_uri("turns:[2001:db8::1]:5349?transport=tcp", Some("123:user"), Some("a+/=@%" )).unwrap(),
            "turns://123%3Auser:a%2B%2F%3D%40%25@[2001:db8::1]:5349?transport=tcp");
        assert_eq!(ice_server_uri("turn://host:3478?transport=udp", Some("user"), Some("pass")).unwrap(),
            "turn://user:pass@host:3478?transport=udp");
    }

    #[test]
    fn missing_or_ambiguous_turn_credentials_fail_without_secret_disclosure() {
        assert!(ice_server_uri("turn:host", Some("private-user"), None).is_err());
        let error = ice_server_uri("turn:secret@host", Some("user"), Some("password")).unwrap_err();
        assert!(!error.contains("secret") && !error.contains("password"));
    }
}

/// The DTLS certificate fingerprint of an SDP offer. Every RTCPeerConnection has its own
/// certificate, so a different fingerprint is a different browser peer; a renegotiation on the
/// same peer (e.g. turning the microphone on) keeps it.
fn offer_fingerprint(sdp: &str) -> Option<String> {
    sdp.lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix("a=fingerprint:"))
        .map(|value| value.trim().to_ascii_uppercase())
}

/// Whether an offer needs a webrtcbin of its own: the first offer does (the pipeline was just
/// built for it), and so does any offer from a different peer.
fn needs_fresh_peer(current: Option<&str>, incoming: Option<&str>) -> bool {
    match (current, incoming) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(a), Some(b)) => a != b,
    }
}

#[cfg(test)]
mod peer_tests {
    use super::*;

    const PEER_A: &str = "v=0\r\na=fingerprint:sha-256 AA:BB\r\nm=video 9\r\n";
    const PEER_A_AGAIN: &str = "v=0\r\nm=audio 9\r\na=sendrecv\r\na=fingerprint:sha-256 aa:bb\r\n";
    const PEER_B: &str = "v=0\r\na=fingerprint:sha-256 CC:DD\r\n";

    #[test]
    fn a_returning_browser_gets_a_new_webrtcbin_but_a_renegotiation_does_not() {
        let a = offer_fingerprint(PEER_A);
        assert_eq!(a.as_deref(), Some("SHA-256 AA:BB"));
        assert!(needs_fresh_peer(None, a.as_deref()), "the first offer");
        assert!(!needs_fresh_peer(a.as_deref(), offer_fingerprint(PEER_A_AGAIN).as_deref()), "mic renegotiation, same peer");
        assert!(needs_fresh_peer(a.as_deref(), offer_fingerprint(PEER_B).as_deref()), "a reconnecting browser");
        assert!(!needs_fresh_peer(a.as_deref(), None), "no fingerprint: keep the peer");
    }
}

fn configure_audio_payload(pipeline: &gstreamer::Pipeline, offer: &str) {
    if let Some(pay) = pipeline.by_name("audiopay") {
        let pt = extract_sdp_payload_type(offer, "OPUS").unwrap_or(111);
        pay.set_property("pt", pt);
    }
}

/// Gives the video stream the payload type the browser offers for its codec, everywhere it is named: the payloader, the
/// caps behind it and the transceiver that answers. Setting only the payloader left the caps at 102, so a browser
/// whose first H264 entry is another number (the AppMageOS Browser offers 96 to 109, Firefox 126 and 97) was promised one
/// number and sent another, or got nothing, and stayed on "connecting" (2026-12-18).
fn configure_video_payload(pipeline: &gstreamer::Pipeline, webrtc: &gstreamer::Element, offer: &str) -> Option<u32> {
    let filter = pipeline.by_name("videortpcaps")?;
    let caps = filter.property::<Option<gstreamer::Caps>>("caps")?;
    let (encoding, current) = {
        let fields = caps.structure(0)?;
        (fields.get::<String>("encoding-name").ok()?, fields.get::<i32>("payload").ok()? as u32)
    };
    let pt = choose_video_payload(offer, &encoding, current)?;
    if pt != current {
        let mut caps = caps;
        caps.make_mut().set("payload", pt as i32);
        filter.set_property("caps", &caps);
        // A replacement peer's pads are not linked yet: its transceiver was given the old caps.
        for pad in webrtc.sink_pads() {
            let transceiver = pad.property::<gstreamer_webrtc::WebRTCRTPTransceiver>("transceiver");
            let video = transceiver.property::<Option<gstreamer::Caps>>("codec-preferences")
                .is_some_and(|c| c.structure(0).is_some_and(|f| f.get::<String>("media").is_ok_and(|m| m == "video")));
            if video { transceiver.set_property("codec-preferences", &caps); }
        }
    }
    if let Some(pay) = pipeline.by_name("videopay") { pay.set_property("pt", pt); }
    Some(pt)
}

/// The payload type to send `encoding` under: `current` when the browser offers it, so a running stream is not
/// renegotiated, else the best offered entry. H264 is sent in packetization mode 1, constrained baseline first.
fn choose_video_payload(offer: &str, encoding: &str, current: u32) -> Option<u32> {
    let video = offer.split("\nm=").find(|m| m.trim_start_matches("m=").starts_with("video"))?;
    let offered: Vec<(u32, u8)> = video.lines().filter_map(|line| {
        let pt = extract_sdp_payload_type(line, encoding)?;
        if !encoding.eq_ignore_ascii_case("H264") { return Some((pt, 0)); }
        let params = video.lines().find_map(|l| l.strip_prefix(&format!("a=fmtp:{pt} "))).unwrap_or("").to_ascii_lowercase();
        if !params.contains("packetization-mode=1") { return Some((pt, 2)); }
        Some((pt, if params.contains("profile-level-id=42") { 0 } else { 1 }))
    }).collect();
    let best = offered.iter().map(|(_, rank)| *rank).min()?;
    offered.iter().find(|(pt, rank)| *pt == current && *rank <= 1)
        .or_else(|| offered.iter().find(|(_, rank)| *rank == best)).map(|(pt, _)| *pt)
}

fn extract_sdp_payload_type(sdp: &str, encoding: &str) -> Option<u32> {
    sdp.lines().find_map(|line| {
        let mut fields = line.strip_prefix("a=rtpmap:")?.split_whitespace();
        let pt = fields.next()?.parse::<u32>().ok()?;
        let (codec, _) = fields.next()?.split_once('/')?;
        (pt <= 127 && codec.eq_ignore_ascii_case(encoding)).then_some(pt)
    })
}

#[cfg(test)]
mod swap_tests {
    use super::swap_webrtcbin;

    #[test]
    fn opus_payload_uses_the_negotiated_codec_and_rejects_invalid_ids() {
        let offer = "m=audio 0 UDP/TLS/RTP/SAVPF 110 111\r\na=rtpmap:111 red/48000/2\r\na=rtpmap:110 opus/48000/2\r\n";
        assert_eq!(super::extract_sdp_payload_type(offer, "OPUS"), Some(110));
        assert_eq!(super::extract_sdp_payload_type("a=rtpmap:111 OPUS/48000/2", "OPUS"), Some(111));
        assert_eq!(super::extract_sdp_payload_type("a=rtpmap:117 MULTIOPUS/48000/6", "OPUS"), None);
        assert_eq!(super::extract_sdp_payload_type("a=rtpmap:200 OPUS/48000/2", "OPUS"), None);
    }
    use gstreamer::prelude::*;

    /// A browser stand-in: a receive-only webrtcbin that offers H264 video, is answered by
    /// `webrtc`, and connects to it in-process. Returns the answer's video payload types and
    /// whether it sends, plus the stand-in's pipeline (keep it alive while media should flow).
    fn connect_browser(webrtc: &gstreamer::Element) -> ((String, bool), gstreamer::Pipeline) {
        connect_browser_with(webrtc, false)
    }

    /// `connect_browser`, optionally sending a live Opus microphone track like Chrome does.
    fn connect_browser_with(webrtc: &gstreamer::Element, microphone: bool) -> ((String, bool), gstreamer::Pipeline) {
        connect_with_opus(webrtc, microphone.then_some(111))
    }

    fn connect_with_opus(webrtc: &gstreamer::Element, opus: Option<u32>) -> ((String, bool), gstreamer::Pipeline) {
        connect_offering(webrtc, opus, "application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000,packetization-mode=(string)1,profile-level-id=(string)640c1f,level-asymmetry-allowed=(string)1")
    }

    fn connect_offering(webrtc: &gstreamer::Element, opus: Option<u32>, video: &str) -> ((String, bool), gstreamer::Pipeline) {
        use std::str::FromStr;
        let offerer = gstreamer::ElementFactory::make("webrtcbin").property_from_str("bundle-policy", "max-bundle").build().unwrap();
        let browser = gstreamer::Pipeline::new();
        browser.add(&offerer).unwrap();
        let sink_bin = browser.clone();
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
        if let Some(pt) = opus {
            let mic = gstreamer::parse::bin_from_description(
                &format!("audiotestsrc is-live=true wave=sine ! audioconvert ! audioresample ! opusenc ! rtpopuspay pt={pt} \
                 ! capsfilter caps=application/x-rtp,media=audio,encoding-name=OPUS,payload={pt},clock-rate=48000"), true).unwrap();
            browser.add(&mic).unwrap();
            let template = offerer.pad_template("sink_%u").unwrap();
            let sink = offerer.request_pad(&template, None, None).unwrap();
            mic.static_pad("src").unwrap().link(&sink).unwrap();
        }
        browser.set_state(gstreamer::State::Playing).unwrap();
        // Chrome's offer: H264, here with a profile the encoder does not produce.
        let caps = gstreamer::Caps::from_str(video).unwrap();
        offerer.emit_by_name::<gstreamer_webrtc::WebRTCRTPTransceiver>("add-transceiver",
            &[&gstreamer_webrtc::WebRTCRTPTransceiverDirection::Recvonly, &caps]);
        let call = |element: &gstreamer::Element, signal: &str, arg: Option<&gstreamer_webrtc::WebRTCSessionDescription>| {
            let promise = gstreamer::Promise::new();
            match arg {
                Some(desc) => element.emit_by_name::<()>(signal, &[desc, &promise]),
                None => element.emit_by_name::<()>(signal, &[&None::<gstreamer::Structure>, &promise]),
            }
            promise.wait();
            promise.get_reply().map(|r| r.to_owned())
        };
        let offer = call(&offerer, "create-offer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("offer").unwrap();
        call(&offerer, "set-local-description", Some(&offer));
        let server = webrtc.parent().unwrap().downcast::<gstreamer::Pipeline>().unwrap();
        super::configure_audio_payload(&server, &offer.sdp().as_text().unwrap());
        super::configure_video_payload(&server, webrtc, &offer.sdp().as_text().unwrap());
        call(webrtc, "set-remote-description", Some(&offer));
        let answer = call(webrtc, "create-answer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("answer").unwrap();
        call(webrtc, "set-local-description", Some(&answer));
        call(&offerer, "set-remote-description", Some(&answer));
        let text = answer.sdp().as_text().unwrap();
        if let Some(pt) = opus {
            if server.by_name("audiopay").is_some() {
                let audio = text.split("m=").find(|m| m.starts_with("audio")).unwrap();
                assert!(audio.contains("a=sendrecv"), "{audio}");
                assert_eq!(super::extract_sdp_payload_type(audio, "OPUS"), Some(pt));
            }
        }
        let video = text.split("m=").find(|m| m.starts_with("video")).expect("a video m-line").to_string();
        let payloads = video.lines().next().unwrap().split_whitespace().skip(3).collect::<Vec<_>>().join(" ");
        ((payloads, video.contains("a=sendonly")), browser)
    }

    /// A phone as touchpad: it offers data channels only and says "hello" on `appmage-input`.
    fn connect_phone(webrtc: &gstreamer::Element) -> gstreamer::Pipeline {
        let phone = gstreamer::Pipeline::new();
        let offerer = gstreamer::ElementFactory::make("webrtcbin").property_from_str("bundle-policy", "max-bundle").build().unwrap();
        phone.add(&offerer).unwrap();
        for (from, to) in [(webrtc.clone(), offerer.clone()), (offerer.clone(), webrtc.clone())] {
            let to = to.downgrade();
            from.connect("on-ice-candidate", false, move |args| {
                if let Some(to) = to.upgrade() {
                    to.emit_by_name::<()>("add-ice-candidate", &[&args[1].get::<u32>().unwrap(), &args[2].get::<String>().unwrap()]);
                }
                None
            });
        }
        phone.set_state(gstreamer::State::Playing).unwrap();
        let channel = offerer.emit_by_name::<gstreamer_webrtc::WebRTCDataChannel>("create-data-channel", &[&"appmage-input", &None::<gstreamer::Structure>]);
        channel.connect("on-open", false, |args| {
            args[0].get::<gstreamer_webrtc::WebRTCDataChannel>().unwrap().emit_by_name::<()>("send-string", &[&"hello"]);
            None
        });
        let call = |element: &gstreamer::Element, signal: &str, arg: Option<&gstreamer_webrtc::WebRTCSessionDescription>| {
            let promise = gstreamer::Promise::new();
            match arg {
                Some(desc) => element.emit_by_name::<()>(signal, &[desc, &promise]),
                None => element.emit_by_name::<()>(signal, &[&None::<gstreamer::Structure>, &promise]),
            }
            promise.wait();
            promise.get_reply().map(|r| r.to_owned())
        };
        let offer = call(&offerer, "create-offer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("offer").unwrap();
        call(&offerer, "set-local-description", Some(&offer));
        call(webrtc, "set-remote-description", Some(&offer));
        let answer = call(webrtc, "create-answer", None).unwrap().get::<gstreamer_webrtc::WebRTCSessionDescription>("answer").unwrap();
        call(webrtc, "set-local-description", Some(&answer));
        call(&offerer, "set-remote-description", Some(&answer));
        phone
    }

    /// An input-only session has no media, for the first phone and for one that comes back.
    #[test]
    fn an_input_only_session_connects_with_data_channels_alone() {
        use crate::source::traits::StreamSource;
        gstreamer::init().unwrap();
        if gstreamer::ElementFactory::find("webrtcbin").is_none() { eprintln!("webrtcbin missing; skipped"); return; }
        let target = crate::control::protocol::DisplayTarget { width: 1280, height: 720, dpr: 1.0 };
        let description = crate::source::InputOnlySource::new("test".into(), "wayland-1".into()).build_pipeline_desc("test", &target).unwrap();
        let pipeline = gstreamer::parse::launch(&description).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
        let (tx, said) = std::sync::mpsc::channel::<String>();
        let listen = move |webrtc: &gstreamer::Element| {
            let tx = tx.clone();
            webrtc.connect("on-data-channel", false, move |args| {
                let tx = tx.clone();
                args[1].get::<gstreamer_webrtc::WebRTCDataChannel>().unwrap().connect("on-message-string", false, move |args| {
                    let _ = tx.send(args[1].get::<String>().unwrap());
                    None
                });
                None
            });
        };
        let hello = || said.recv_timeout(std::time::Duration::from_secs(10)).ok();
        pipeline.set_state(gstreamer::State::Ready).unwrap();
        let first = pipeline.by_name("webrtc").unwrap();
        listen(&first);
        pipeline.set_state(gstreamer::State::Playing).unwrap();
        let phone = connect_phone(&first);
        assert!(connected(&first), "the first phone connects");
        assert_eq!(hello().as_deref(), Some("hello"));
        phone.set_state(gstreamer::State::Null).unwrap();

        let (second, pending) = swap_webrtcbin(&pipeline, &first, &|w| { listen(w); Ok(()) }).expect("swap");
        let _phone = connect_phone(&second);
        pending.complete().expect("nothing to link");
        assert!(connected(&second), "the phone that comes back connects");
        assert_eq!(hello().as_deref(), Some("hello"));
        pipeline.set_state(gstreamer::State::Null).unwrap();
    }

    fn connected(webrtc: &gstreamer::Element) -> bool {
        for _ in 0..50 {
            let state = webrtc.property::<gstreamer_webrtc::WebRTCPeerConnectionState>("connection-state");
            if state == gstreamer_webrtc::WebRTCPeerConnectionState::Connected { return true; }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        false
    }

    #[test]
    fn the_video_payload_is_one_the_browser_offers() {
        use super::choose_video_payload as choose;
        let ours = "v=0\r\nm=video 9 X 96 97 102\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=640c1f\r\na=rtpmap:97 H264/90000\r\na=fmtp:97 packetization-mode=0;profile-level-id=42001f\r\na=rtpmap:102 H264/90000\r\na=fmtp:102 packetization-mode=1;profile-level-id=42001f\r\nm=audio 9 X 110\r\na=rtpmap:110 OPUS/48000/2\r\n";
        assert_eq!(choose(ours, "H264", 102), Some(102), "the running number is kept when it is offered");
        assert_eq!(choose(&ours.replace(":102 ", ":126 "), "H264", 102), Some(126), "else constrained baseline, mode 1");
        assert_eq!(choose("m=video 9 X 97\na=rtpmap:97 H264/90000\n", "H264", 102), Some(97));
        assert_eq!(choose("m=video 9 X 96\na=rtpmap:96 VP8/90000\n", "H264", 102), None);
    }

    /// The number promised in the answer is the number on the wire, for the first viewer and for one that takes over
    /// a session another browser started with a different number.
    #[test]
    fn video_is_sent_under_the_number_that_was_answered() {
        gstreamer::init().unwrap();
        if gstreamer::ElementFactory::find("webrtcbin").is_none() || gstreamer::ElementFactory::find("openh264enc").is_none() {
            eprintln!("webrtcbin or openh264enc missing; skipped");
            return;
        }
        let h264 = |pt: u32| format!("application/x-rtp,media=video,encoding-name=H264,payload={pt},clock-rate=90000,packetization-mode=(string)1,profile-level-id=(string)42e01f,level-asymmetry-allowed=(string)1");
        let pipeline = gstreamer::parse::launch(
            "webrtcbin name=webrtc bundle-policy=max-bundle \
             videotestsrc is-live=true ! video/x-raw,width=320,height=240 ! openh264enc ! h264parse \
             ! rtph264pay name=videopay pt=102 config-interval=-1 \
             ! capsfilter name=videortpcaps caps=application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc.",
        ).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
        let received = |browser: &gstreamer::Pipeline| -> Option<i32> {
            for _ in 0..50 {
                let pad = browser.iterate_elements().into_iter().flatten().find(|e| e.factory().is_some_and(|f| f.name() == "fakesink"))
                    .and_then(|e| e.static_pad("sink"));
                if let Some(pt) = pad.and_then(|p| p.current_caps()).and_then(|c| c.structure(0)?.get::<i32>("payload").ok()) { return Some(pt); }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            None
        };
        pipeline.set_state(gstreamer::State::Ready).unwrap();
        let old = pipeline.by_name("webrtc").unwrap();
        let (first, browser) = connect_offering(&old, None, &h264(96));
        assert_eq!(first, ("96".to_string(), true), "the first viewer");
        pipeline.set_state(gstreamer::State::Playing).unwrap();
        assert!(connected(&old), "the first viewer connects");
        assert_eq!(received(&browser), Some(96), "the first viewer gets video");
        browser.set_state(gstreamer::State::Null).unwrap();
        let (new, pending) = swap_webrtcbin(&pipeline, &old, &|_| Ok(())).expect("swap");
        let (second, other) = connect_offering(&new, None, &h264(126));
        assert_eq!(second, ("126".to_string(), true), "the viewer that takes over");
        pending.complete().expect("link");
        assert!(connected(&new), "the viewer that takes over connects");
        assert_eq!(received(&other), Some(126), "the viewer that takes over gets video");
        pipeline.set_state(gstreamer::State::Null).unwrap();
    }

    /// A replacement peer must answer like the first one: send the encoder's video. It was
    /// answered while H264 already streamed, the stream's caps (profile-level-id) matched none of
    /// the browser's H264 entries, the answer set video inactive, and the viewer waited for video
    /// frames forever (2026-12-04).
    #[test]
    fn a_replacement_peer_answers_like_the_first() {
        gstreamer::init().unwrap();
        if gstreamer::ElementFactory::find("webrtcbin").is_none() || gstreamer::ElementFactory::find("openh264enc").is_none() {
            eprintln!("webrtcbin or openh264enc missing; skipped");
            return;
        }
        let pipeline = gstreamer::parse::launch(
            "webrtcbin name=webrtc bundle-policy=max-bundle \
             videotestsrc is-live=true ! video/x-raw,width=320,height=240 ! openh264enc ! h264parse \
             ! rtph264pay pt=102 config-interval=-1 \
             ! application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc.",
        ).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
        // The first peer is answered before media flows, as in initialize_pipeline.
        pipeline.set_state(gstreamer::State::Ready).unwrap();
        let old = pipeline.by_name("webrtc").unwrap();
        let (first, first_browser) = connect_browser(&old);
        assert_eq!(first, ("102".to_string(), true), "the first peer");
        pipeline.set_state(gstreamer::State::Playing).unwrap();
        assert!(connected(&old), "the first peer connects");
        std::thread::sleep(std::time::Duration::from_millis(500));
        // The browser reloads.
        first_browser.set_state(gstreamer::State::Null).unwrap();
        let (new, pending) = swap_webrtcbin(&pipeline, &old, &|_| Ok(())).expect("swap");
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(pipeline.by_name("webrtc").unwrap() == new, "the new webrtcbin takes the name");
        let (second, _second_browser) = connect_browser(&new);
        assert_eq!(second, ("102".to_string(), true), "the replacement peer");
        pending.complete().expect("link");
        assert!(connected(&new), "the replacement peer connects");
        pipeline.set_state(gstreamer::State::Null).unwrap();
    }

    /// The microphone relay becomes the desktop's default source only when a browser actually
    /// sends a microphone: a viewer without one left the wake word and voice listening to the
    /// relay's silence (2026-12-08). `on_linked` is that signal.
    #[test]
    fn only_a_peer_that_sends_a_microphone_reports_it_linked() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        gstreamer::init().unwrap();
        for f in ["webrtcbin", "openh264enc", "opusenc", "opusdec"] {
            if gstreamer::ElementFactory::find(f).is_none() { eprintln!("{f} missing; skipped"); return; }
        }
        for microphone in [false, true] {
            let pipeline = gstreamer::parse::launch(
                "webrtcbin name=webrtc bundle-policy=max-bundle \
                 videotestsrc is-live=true ! video/x-raw,width=320,height=240 ! openh264enc ! h264parse \
                 ! rtph264pay pt=102 config-interval=-1 \
                 ! application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc. \
                 audiotestsrc is-live=true volume=0 ! audioconvert ! audioresample ! opusenc ! rtpopuspay pt=111 \
                 ! application/x-rtp,media=audio,encoding-name=OPUS,payload=111,clock-rate=48000 ! webrtc.",
            ).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
            let mic = gstreamer::parse::bin_from_description(
                "queue max-size-buffers=5 leaky=downstream ! rtpopusdepay ! opusdec ! fakesink sync=false async=false", true).unwrap();
            pipeline.add(&mic).unwrap();
            pipeline.set_state(gstreamer::State::Ready).unwrap();
            let webrtc = pipeline.by_name("webrtc").unwrap();
            let linked = Arc::new(AtomicUsize::new(0));
            let count = linked.clone();
            super::link_incoming_microphone_then(&webrtc, mic.downgrade(), "test".into(), Arc::new(move || { count.fetch_add(1, Ordering::Relaxed); }));
            let (_, _browser) = connect_browser_with(&webrtc, microphone);
            pipeline.set_state(gstreamer::State::Playing).unwrap();
            assert!(connected(&webrtc), "the peer connects");
            std::thread::sleep(std::time::Duration::from_millis(1500));
            assert_eq!(linked.load(Ordering::Relaxed), usize::from(microphone), "microphone sent: {microphone}");
            pipeline.set_state(gstreamer::State::Null).unwrap();
        }
    }

    /// The browser's microphone keeps reaching the source's consumer after a reload: the
    /// replacement peer's audio track is linked like the first one's. The session also sends
    /// audio (the guest's sound), so the microphone shares the audio m-line, as in a VM console
    /// whose reload stopped the remote microphone (2026-12-04).
    #[test]
    fn a_replacement_peer_keeps_the_microphone() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        gstreamer::init().unwrap();
        for f in ["webrtcbin", "openh264enc", "opusenc", "opusdec"] {
            if gstreamer::ElementFactory::find(f).is_none() { eprintln!("{f} missing; skipped"); return; }
        }
        let pipeline = gstreamer::parse::launch(
            "webrtcbin name=webrtc bundle-policy=max-bundle \
             videotestsrc is-live=true ! video/x-raw,width=320,height=240 ! openh264enc ! h264parse \
             ! rtph264pay pt=102 config-interval=-1 \
             ! application/x-rtp,media=video,encoding-name=H264,payload=102,clock-rate=90000 ! webrtc. \
             audiotestsrc is-live=true volume=0 ! audioconvert ! audioresample ! opusenc ! rtpopuspay name=audiopay \
             ! application/x-rtp,media=audio,encoding-name=OPUS,clock-rate=48000 ! webrtc.",
        ).unwrap().downcast::<gstreamer::Pipeline>().unwrap();
        let mic = gstreamer::parse::bin_from_description(
            "queue max-size-buffers=5 leaky=downstream ! rtpopusdepay ! opusdec ! fakesink name=micsink sync=false async=false", true).unwrap();
        pipeline.add(&mic).unwrap();
        let received = Arc::new(AtomicUsize::new(0));
        let counter = received.clone();
        mic.by_name("micsink").unwrap().static_pad("sink").unwrap().add_probe(gstreamer::PadProbeType::BUFFER, move |_, _| {
            counter.fetch_add(1, Ordering::Relaxed);
            gstreamer::PadProbeReturn::Ok
        });
        pipeline.set_state(gstreamer::State::Ready).unwrap();
        let old = pipeline.by_name("webrtc").unwrap();
        super::link_incoming_microphone(&old, mic.downgrade(), "test".into());
        let (_, first_browser) = connect_with_opus(&old, Some(110));
        pipeline.set_state(gstreamer::State::Playing).unwrap();
        assert!(connected(&old), "the first peer connects");
        std::thread::sleep(std::time::Duration::from_millis(1500));
        assert!(received.load(Ordering::Relaxed) > 0, "the first peer's microphone arrives");
        first_browser.set_state(gstreamer::State::Null).unwrap();
        let (new, pending) = swap_webrtcbin(&pipeline, &old, &|_| Ok(())).expect("swap");
        super::link_incoming_microphone(&new, mic.downgrade(), "test".into());
        let (_, second_browser) = connect_with_opus(&new, Some(111));
        pending.complete().expect("link");
        assert!(connected(&new), "the replacement peer connects");
        let before = received.load(Ordering::Relaxed);
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let after = received.load(Ordering::Relaxed);
        assert!(after > before + 10, "the replacement peer's microphone arrives: {before} -> {after}");
        second_browser.set_state(gstreamer::State::Null).unwrap();
        pipeline.set_state(gstreamer::State::Null).unwrap();
    }
}
