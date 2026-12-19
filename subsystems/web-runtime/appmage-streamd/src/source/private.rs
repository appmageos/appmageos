use async_trait::async_trait;
use tracing::info;

use crate::control::protocol::DisplayTarget;
use crate::input::protocol::InputMessage;
use crate::runtime::GlibBridge;
use crate::session::capabilities::SourceCapabilities;
use crate::source::traits::{AuthResult, SourceError, StreamSource};

pub enum PrivateSessionPhase {
    PreLogin,
    Authenticated { user_id: u32, wayland_display: String },
}

pub struct PrivateSessionSource {
    id: String,
    phase: PrivateSessionPhase,
    capabilities: SourceCapabilities,
    bridge: Option<GlibBridge>,
}

impl PrivateSessionSource {
    pub fn new(id: String) -> Self {
        Self {
            id,
            phase: PrivateSessionPhase::PreLogin,
            capabilities: SourceCapabilities::private_default(),
            bridge: None,
        }
    }
}

#[async_trait]
impl StreamSource for PrivateSessionSource {
    fn id(&self) -> &str {
        &self.id
    }

    fn source_type(&self) -> &str {
        "private"
    }

    fn capabilities(&self) -> SourceCapabilities {
        self.capabilities.clone()
    }

    async fn start(&mut self, bridge: &GlibBridge) -> Result<(), SourceError> {
        info!(sessionId = %self.id, "Starting PrivateSessionSource in PreLogin mode");
        self.bridge = Some(bridge.clone());
        Ok(())
    }

    async fn stop(&mut self) -> Result<(), SourceError> {
        info!(sessionId = %self.id, "Stopping PrivateSessionSource");
        self.bridge = None;
        Ok(())
    }

    async fn apply_display_target(&mut self, target: &DisplayTarget) -> Result<(), SourceError> {
        info!(
            sessionId = %self.id,
            width = target.width,
            height = target.height,
            "Private session display resize requested"
        );
        Ok(())
    }

    async fn handle_input(&mut self, event: &InputMessage) -> Result<(), SourceError> {
        tracing::trace!(sessionId = %self.id, event = ?event, "Private session input received");
        Ok(())
    }

    async fn handle_auth(&mut self, _payload: &str) -> Result<AuthResult, SourceError> {
        info!(sessionId = %self.id, "Private session authentication payload received over auth DataChannel");
        // Relay to local PAM supervisor socket if available
        let auth_sock_path = format!("/run/appmage/remote-sessions/{}/auth.sock", self.id);
        if std::path::Path::new(&auth_sock_path).exists() {
            if let Ok(mut stream) = tokio::net::UnixStream::connect(&auth_sock_path).await {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                let (reader, mut writer) = stream.split();
                let mut lines = BufReader::new(reader).lines();
                let req = format!("{}\n", _payload);
                if writer.write_all(req.as_bytes()).await.is_ok() {
                    let _ = writer.flush().await;
                    while let Ok(Some(line)) = lines.next_line().await {
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) {
                            if val.get("type").and_then(|v| v.as_str()) == Some("auth-progress") {
                                if let Some(ref b) = self.bridge {
                                    b.send_data_channel(self.id.clone(), "appmage-auth".to_string(), line);
                                }
                                continue;
                            }
                        }
                        return Ok(AuthResult::Response(line));
                    }
                }
            }
        }
        Ok(AuthResult::Handled)
    }

    fn build_pipeline_desc(&mut self, _session_id: &str, _target: &DisplayTarget) -> Result<String, SourceError> {
        // Pre-login placeholder: 64x64 black at 1 FPS with silent low-bitrate audio.
        // Uses virtually 0.0% CPU while awaiting user credentials.
        let fps = 1u32;
        let bitrate = 64_000u64;

        let selected_enc = crate::source::encoder::select_video_encoder(bitrate, fps);
        let enc_pipeline = selected_enc.pipeline_str.replace("name=videocaps", "name=placeholdercaps");
        let encoding_name = selected_enc.encoding_name;
        let payload_type = selected_enc.rtp_payload_type;

        let desc = format!(
            r#"
            webrtcbin name=webrtc bundle-policy=max-bundle
            videotestsrc is-live=true do-timestamp=true pattern=black
              ! queue name=videoqueue max-size-buffers=2 leaky=downstream
              ! video/x-raw,width=64,height=64,framerate=1/1,pixel-aspect-ratio=1/1
              ! queue max-size-buffers=2 leaky=downstream
              {enc_pipeline}
              ! queue name=videowebrtcqueue max-size-buffers=0 max-size-bytes=0 max-size-time=100000000
              ! capsfilter name=videortpcaps caps=application/x-rtp,media=video,encoding-name={encoding_name},payload={payload_type},clock-rate=90000
              ! webrtc.
            audiotestsrc is-live=true wave=silence do-timestamp=true samplesperbuffer=960
              ! audio/x-raw,rate=16000,channels=1
              ! audioconvert ! audioresample
              ! opusenc audio-type=restricted-lowdelay bitrate=8000
              ! rtpopuspay name=audiopay
              ! queue max-size-buffers=2 leaky=downstream
              ! application/x-rtp,media=audio,encoding-name=OPUS,clock-rate=48000
              ! webrtc.
            "#,
            enc_pipeline = enc_pipeline,
            encoding_name = encoding_name,
            payload_type = payload_type
        );

        Ok(desc)
    }
}
