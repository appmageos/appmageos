//! A phone as touchpad and keyboard: data channels only. The desktop is not captured, nothing is
//! encoded and no sound is sent (remote-desktop-architecture.md, "Input-Only Session").
use async_trait::async_trait;

use crate::control::protocol::DisplayTarget;
use crate::input::protocol::InputMessage;
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::source::input_socket::InputSocket;
use crate::source::traits::{SourceError, StreamSource};

pub struct InputOnlySource {
    id: String,
    wayland_display: String,
    input: InputSocket,
}

impl InputOnlySource {
    pub fn new(id: String, wayland_display: String) -> Self {
        Self { input: InputSocket::new(&id), id, wayland_display }
    }
}

#[async_trait]
impl StreamSource for InputOnlySource {
    fn id(&self) -> &str { &self.id }
    fn source_type(&self) -> &str { "input" }
    fn capabilities(&self) -> SourceCapabilities { SourceCapabilities::input_only() }

    async fn start(&mut self, _bridge: &GlibBridge) -> Result<(), SourceError> { Ok(()) }
    async fn stop(&mut self) -> Result<(), SourceError> {
        self.input.close();
        Ok(())
    }
    async fn apply_display_target(&mut self, _target: &DisplayTarget) -> Result<(), SourceError> { Ok(()) }

    async fn handle_input(&mut self, event: &InputMessage) -> Result<(), SourceError> {
        if let Ok(json) = serde_json::to_string(event) { self.input.send(&json).await; }
        Ok(())
    }
    async fn handle_raw_input(&mut self, text: &str) -> Result<(), SourceError> {
        self.input.send(text).await;
        Ok(())
    }
    async fn takes_gestures(&self) -> bool { crate::input::wayfire::takes_gestures(&self.wayland_display).await }

    /// Only the peer. The sink makes it a pipeline: a description of one element isn't one.
    fn build_pipeline_desc(&mut self, _session_id: &str, _target: &DisplayTarget) -> Result<String, SourceError> {
        Ok("webrtcbin name=webrtc bundle-policy=max-bundle fakesink name=nomedia async=false sync=false".into())
    }
}
