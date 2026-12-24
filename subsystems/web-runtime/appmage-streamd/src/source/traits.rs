use async_trait::async_trait;
use crate::control::protocol::DisplayTarget;
use crate::input::protocol::InputMessage;
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;

#[derive(Debug, thiserror::Error)]
pub enum SourceError {
    #[error("Source initialization failed: {0}")]
    InitFailed(String),
    #[error("Source connection failed: {0}")]
    ConnectionFailed(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("GStreamer element error: {0}")]
    Gstreamer(String),
    #[error("Operation not supported: {0}")]
    NotSupported(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthResult {
    Handled,
    Success { username: String },
    Failure { reason: String },
    Response(String),
    NotApplicable,
}

#[async_trait]
pub trait StreamSource: Send + Sync {
    fn id(&self) -> &str;
    fn source_type(&self) -> &str;
    fn capabilities(&self) -> SourceCapabilities;

    async fn start(&mut self, bridge: &GlibBridge) -> Result<(), SourceError>;
    async fn stop(&mut self) -> Result<(), SourceError>;

    async fn apply_display_target(&mut self, target: &DisplayTarget) -> Result<(), SourceError>;
    async fn handle_input(&mut self, event: &InputMessage) -> Result<(), SourceError>;
    async fn handle_raw_input(&mut self, _text: &str) -> Result<(), SourceError> {
        Ok(())
    }
    async fn handle_auth(&mut self, _payload: &str) -> Result<AuthResult, SourceError> {
        Ok(AuthResult::NotApplicable)
    }

    /// The size of the picture this source captures, when it is known.
    fn picture_size(&self) -> Option<(i32, i32)> {
        crate::source::geometry::picture_size(None)
    }

    /// The monitor this source shows, by its connector name.
    fn monitor(&self) -> Option<String> {
        None
    }

    /// The Wayland display of the desktop this source captures, or None when it captures none.
    fn captured_display(&self) -> Option<String> {
        None
    }

    /// Tells when the shown monitor went away or changed its shape. Given out once.
    fn take_monitor_watch(&mut self) -> Option<tokio::sync::mpsc::Receiver<crate::source::monitors::Change>> {
        None
    }

    /// The Wayland session whose clipboard the `appmage-clipboard` channel reads and writes, or
    /// None when this source has no reachable clipboard (the channel then stays inert).
    fn clipboard_env(&self) -> Option<crate::clipboard::ClipboardEnv> {
        None
    }

    /// Whether touchpad gestures reach this source's desktop now.
    async fn takes_gestures(&self) -> bool { false }

    /// Constructs the complete GStreamer pipeline description linking media sources to `webrtcbin name=webrtc`.
    fn build_pipeline_desc(&mut self, session_id: &str, target: &DisplayTarget) -> Result<String, SourceError>;

    /// Hook called immediately after the GStreamer pipeline has been constructed from the description.
    fn on_pipeline_created(&mut self, _pipeline: &gstreamer::Pipeline) -> Result<(), SourceError> {
        Ok(())
    }

    /// Called for every browser peer's webrtcbin: the first, and each that replaces it while
    /// capture keeps running. Link incoming tracks (the browser microphone) here, not in
    /// `on_pipeline_created`, so a replacement peer gets them too.
    fn on_peer_created(&mut self, _webrtc: &gstreamer::Element) -> Result<(), SourceError> {
        Ok(())
    }

    /// Creates or connects the GStreamer video source element (e.g. pipewiresrc, appsrc).
    fn create_video_element(&mut self, _pipeline: &gstreamer::Pipeline) -> Result<gstreamer::Element, SourceError> {
        Err(SourceError::NotSupported("create_video_element is deprecated in favor of build_pipeline_desc".to_string()))
    }

    /// Creates or connects the GStreamer audio output element (e.g. pulsesrc, pipewiresrc, appsrc).
    fn create_audio_out_element(&mut self, _pipeline: &gstreamer::Pipeline) -> Result<Option<gstreamer::Element>, SourceError> {
        Ok(None)
    }

    /// Pushes incoming browser microphone PCM audio into this source.
    fn handle_audio_in_pcm(&mut self, _pcm_data: &[i16], _rate: u32, _channels: u32) -> Result<(), SourceError> {
        Ok(())
    }
}
