// subsystems/web-runtime/local-speech-server/src/main.rs
//
// Real local STT/TTS runner for local-ai-engine-architecture.md, launched by
// LocalAiOrchestrator exactly like llama-server (systemd-run --user --scope,
// resource-ceilinged, health-polled). One process handles exactly one of
// --mode stt / --mode tts, matching the orchestrator's per-kind runner model
// (see LocalAiOrchestrator._execCommandFor's "stt"/"tts"/"llm"/"embed" cases).
//
// Uses the same sherpa-onnx Rust crate already proven working in this OS by
// wakeword-server (streaming keyword spotting) -- here for full streaming ASR
// (OnlineRecognizer) and offline TTS (OfflineTts) instead.
//
// Wire protocol (deliberately internal/ours, not Deepgram's): LocalAIProvider.js
// is the only client and translates this into the public Deepgram-shaped
// callback contract (see LocalAIProvider's own header comment). This process
// only needs to be internally consistent with LocalAIProvider.js, not with
// Deepgram's wire format.
//
//   GET  /health                     -> "ok" once the model is loaded and ready.
//   WS   /v1/stt                     -> client sends binary WS frames of raw
//                                        PCM16LE mono 16kHz audio; server sends
//                                        text WS frames of JSON:
//                                          {"event":"transcript","text":...,"isFinal":bool,"confidence":1.0}
//                                          {"event":"vad_stop"}
//                                        Client may send the text frame "close" to end the stream early.
//   POST /v1/audio/speech            -> body: {"text":str,"voice":str|null,"speed":f32|null}
//                                        response: 200 audio/wav body (or 4xx/5xx JSON {"error":...})

mod own_host;

use serde::{Deserialize, Serialize};
use sherpa_onnx::{
    GenerationConfig, OfflineModelConfig, OfflineMoonshineModelConfig, OfflineRecognizer,
    OfflineRecognizerConfig, OfflineTts, OfflineTtsConfig, OfflineTtsModelConfig,
    OfflineTtsVitsModelConfig, SileroVadModelConfig, VadModelConfig, VoiceActivityDetector,
};
use std::io::Write;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

const SAMPLE_RATE: i32 = 16000;

/// Bundled with the OS image like the wakeword model (mkosi.extra), not
/// download-managed like the LLM/embed/STT/TTS catalog entries -- VAD is
/// shared low-level infra, not a user-selectable "model", matching how
/// wakeword-server bundles its own sherpa-onnx model directory.
const DEFAULT_VAD_MODEL: &str = "/usr/share/appmage/models/silero-vad/silero_vad.onnx";

#[derive(Debug, Clone)]
struct Args {
    port: u16,
    mode: Mode,
    // stt (moonshine: k2-fsa's sherpa-onnx conversion needs all 4 files, see
    // https://huggingface.co/csukuangfj/sherpa-onnx-moonshine-tiny-en-int8)
    preprocessor: Option<String>,
    encoder: Option<String>,
    uncached_decoder: Option<String>,
    cached_decoder: Option<String>,
    tokens: Option<String>,
    vad_model: String,
    // tts
    vits_model: Option<String>,
    vits_tokens: Option<String>,
    vits_data_dir: Option<String>,
    vits_lexicon: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Stt,
    Tts,
}

fn parse_args() -> Args {
    let mut port: u16 = 0;
    let mut mode: Option<Mode> = None;
    let mut preprocessor = None;
    let mut encoder = None;
    let mut uncached_decoder = None;
    let mut cached_decoder = None;
    let mut tokens = None;
    let mut vad_model = DEFAULT_VAD_MODEL.to_string();
    let mut vits_model = None;
    let mut vits_tokens = None;
    let mut vits_data_dir = None;
    let mut vits_lexicon = None;

    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = || it.next().expect("missing value for argument");
        match arg.as_str() {
            "--port" => port = val().parse().expect("--port must be a number"),
            "--mode" => {
                mode = Some(match val().as_str() {
                    "stt" => Mode::Stt,
                    "tts" => Mode::Tts,
                    other => panic!("unknown --mode '{other}', expected stt|tts"),
                })
            }
            "--preprocessor" => preprocessor = Some(val()),
            "--encoder" => encoder = Some(val()),
            "--uncached-decoder" => uncached_decoder = Some(val()),
            "--cached-decoder" => cached_decoder = Some(val()),
            "--tokens" => tokens = Some(val()),
            "--vad-model" => vad_model = val(),
            "--vits-model" => vits_model = Some(val()),
            "--vits-tokens" => vits_tokens = Some(val()),
            "--vits-data-dir" => vits_data_dir = Some(val()),
            "--vits-lexicon" => vits_lexicon = Some(val()),
            other => panic!("unknown argument '{other}'"),
        }
    }

    Args {
        port,
        mode: mode.expect("--mode stt|tts is required"),
        preprocessor,
        encoder,
        uncached_decoder,
        cached_decoder,
        tokens,
        vad_model,
        vits_model,
        vits_tokens,
        vits_data_dir,
        vits_lexicon,
    }
}

#[tokio::main]
async fn main() {
    let args = parse_args();
    if args.port == 0 {
        panic!("--port is required");
    }

    match args.mode {
        Mode::Stt => run_stt_server(args).await,
        Mode::Tts => run_tts_server(args).await,
    }
}

// ---------------------------------------------------------------------------
// STT
// ---------------------------------------------------------------------------

/// Moonshine (the catalog's STT family, local-ai-engine-architecture.md §3) is only exposed by
/// sherpa-onnx as an OFFLINE (batch) model -- there is no OnlineRecognizer support for it. Real
/// low-latency "streaming" is therefore built the same way sherpa-onnx's own examples do it: a
/// Silero VAD continuously segments the incoming audio, and each completed speech segment is
/// decoded in one fast offline pass. This means transcripts only ever arrive as one full,
/// isFinal:true result per utterance (no word-by-word partials the way Deepgram's `is_final:
/// false` interim results work) -- a real, disclosed product limitation of this model family,
/// not a bug to silently hide behind a fabricated "partial" event.
async fn run_stt_server(args: Args) {
    let mut recognizer_config = OfflineRecognizerConfig::default();
    recognizer_config.model_config = OfflineModelConfig {
        moonshine: OfflineMoonshineModelConfig {
            preprocessor: args.preprocessor.clone(),
            encoder: args.encoder.clone(),
            uncached_decoder: args.uncached_decoder.clone(),
            cached_decoder: args.cached_decoder.clone(),
            ..OfflineMoonshineModelConfig::default()
        },
        tokens: args.tokens.clone(),
        ..OfflineModelConfig::default()
    };
    let recognizer = Arc::new(
        OfflineRecognizer::create(&recognizer_config)
            .unwrap_or_else(|| panic!("failed to create OfflineRecognizer from {recognizer_config:?}")),
    );

    let vad_config = VadModelConfig {
        silero_vad: SileroVadModelConfig {
            model: Some(args.vad_model.clone()),
            threshold: 0.5,
            min_silence_duration: 0.5,
            min_speech_duration: 0.25,
            window_size: 512,
            max_speech_duration: 20.0,
        },
        sample_rate: SAMPLE_RATE,
        num_threads: 1,
        ..VadModelConfig::default()
    };

    eprintln!("[local-speech-server] STT ready on port {}", args.port);
    serve(args.port, move |stream, path| {
        let recognizer = Arc::clone(&recognizer);
        let vad_config = vad_config.clone();
        async move {
            if path == "/health" {
                respond_http(stream, 200, "text/plain", b"ok").await;
            } else if path.starts_with("/v1/stt") {
                let vad = VoiceActivityDetector::create(&vad_config, 30.0)
                    .unwrap_or_else(|| panic!("failed to create VoiceActivityDetector from {vad_config:?}"));
                handle_stt_ws(stream, recognizer, vad).await;
            } else {
                respond_http(stream, 404, "text/plain", b"not found").await;
            }
        }
    })
    .await;
}

#[derive(Serialize)]
#[serde(tag = "event")]
enum SttEvent {
    #[serde(rename = "speech_start")]
    SpeechStart,
    #[serde(rename = "transcript")]
    Transcript {
        text: String,
        #[serde(rename = "isFinal")]
        is_final: bool,
        confidence: f32,
    },
    #[serde(rename = "vad_stop")]
    VadStop,
}

async fn handle_stt_ws(stream: TcpStream, recognizer: Arc<OfflineRecognizer>, vad: VoiceActivityDetector) {
    let ws = match tokio_tungstenite::accept_async(stream).await {
        Ok(ws) => ws,
        Err(err) => {
            eprintln!("[local-speech-server] STT websocket handshake failed: {err}");
            return;
        }
    };
    use futures_util::{SinkExt, StreamExt};
    let (mut write, mut read) = ws.split();
    let mut was_speaking = false;

    while let Some(msg) = read.next().await {
        let msg = match msg {
            Ok(m) => m,
            Err(err) => {
                eprintln!("[local-speech-server] STT websocket read error: {err}");
                break;
            }
        };
        match msg {
            Message::Binary(bytes) => {
                let samples = pcm16le_to_f32(&bytes);
                vad.accept_waveform(&samples);

                let is_speaking = vad.detected();
                if is_speaking && !was_speaking {
                    send_json(&mut write, &SttEvent::SpeechStart).await;
                }
                was_speaking = is_speaking;

                while !vad.is_empty() {
                    let text = decode_front_segment(&recognizer, &vad);
                    vad.pop();
                    if !text.trim().is_empty() {
                        send_json(&mut write, &SttEvent::Transcript { text, is_final: true, confidence: 1.0 }).await;
                    }
                    send_json(&mut write, &SttEvent::VadStop).await;
                }
            }
            Message::Text(text) if text == "close" => break,
            Message::Close(_) => break,
            _ => {}
        }
    }

    vad.flush();
    while !vad.is_empty() {
        let text = decode_front_segment(&recognizer, &vad);
        vad.pop();
        if !text.trim().is_empty() {
            send_json(&mut write, &SttEvent::Transcript { text, is_final: true, confidence: 1.0 }).await;
        }
    }
    let _ = write.close().await;
}

fn decode_front_segment(recognizer: &OfflineRecognizer, vad: &VoiceActivityDetector) -> String {
    let segment = vad.front().expect("caller checked vad.is_empty() first");
    let offline_stream = recognizer.create_stream();
    offline_stream.accept_waveform(SAMPLE_RATE, segment.samples());
    recognizer.decode(&offline_stream);
    offline_stream.get_result().map(|r| r.text).unwrap_or_default()
}

async fn send_json<S>(write: &mut S, event: &SttEvent)
where
    S: futures_util::Sink<Message> + Unpin,
{
    if let Ok(json) = serde_json::to_string(event) {
        let _ = futures_util::SinkExt::send(write, Message::Text(json)).await;
    }
}

fn pcm16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
        .collect()
}

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

async fn run_tts_server(args: Args) {
    let config = OfflineTtsConfig {
        model: OfflineTtsModelConfig {
            vits: OfflineTtsVitsModelConfig {
                model: args.vits_model.clone(),
                tokens: args.vits_tokens.clone(),
                data_dir: args.vits_data_dir.clone(),
                lexicon: args.vits_lexicon.clone(),
                ..OfflineTtsVitsModelConfig::default()
            },
            num_threads: 1,
            ..OfflineTtsModelConfig::default()
        },
        ..OfflineTtsConfig::default()
    };

    let tts = Arc::new(
        OfflineTts::create(&config)
            .unwrap_or_else(|| panic!("failed to create OfflineTts from {config:?}")),
    );

    eprintln!("[local-speech-server] TTS ready on port {}", args.port);
    serve(args.port, move |stream, path| {
        let tts = Arc::clone(&tts);
        async move {
            if path == "/health" {
                respond_http(stream, 200, "text/plain", b"ok").await;
            } else if path.starts_with("/v1/audio/speech") {
                handle_tts_http(stream, tts).await;
            } else {
                respond_http(stream, 404, "text/plain", b"not found").await;
            }
        }
    })
    .await;
}

#[derive(Deserialize)]
struct TtsRequest {
    text: String,
    #[allow(dead_code)]
    voice: Option<String>,
    speed: Option<f32>,
}

async fn handle_tts_http(mut stream: TcpStream, tts: Arc<OfflineTts>) {
    let body = match read_http_request_body(&mut stream).await {
        Ok(b) => b,
        Err(err) => {
            eprintln!("[local-speech-server] TTS request read error: {err}");
            return;
        }
    };

    let req: TtsRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(err) => {
            let msg = format!("{{\"error\":\"invalid request body: {err}\"}}");
            respond_http(stream, 400, "application/json", msg.as_bytes()).await;
            return;
        }
    };
    if req.text.trim().is_empty() {
        respond_http(stream, 400, "application/json", b"{\"error\":\"text is required\"}").await;
        return;
    }

    let gen_config = GenerationConfig {
        speed: req.speed.unwrap_or(1.0),
        ..GenerationConfig::default()
    };

    let audio = tts.generate_with_config(&req.text, &gen_config, None::<fn(&[f32], f32) -> bool>);
    // GeneratedAudio wraps a raw C pointer (not Send) -- pull the encoded WAV bytes
    // out of it and drop it before the .await below, so the await doesn't have to
    // hold a non-Send value live across a suspend point.
    let wav = audio.map(|audio| encode_wav(audio.samples(), audio.sample_rate()));
    match wav {
        Some(wav) => {
            respond_http(stream, 200, "audio/wav", &wav).await;
        }
        None => {
            respond_http(
                stream,
                500,
                "application/json",
                b"{\"error\":\"tts generation failed\"}",
            )
            .await;
        }
    }
}

/// Minimal PCM16 mono WAV encoder -- avoids pulling in a wav-writing crate for
/// a handful of header bytes; sherpa_onnx::GeneratedAudio::save() writes to a
/// file, not a buffer, so it can't be reused directly for an HTTP response body.
fn encode_wav(samples: &[f32], sample_rate: i32) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = s.clamp(-1.0, 1.0);
        let v = (clamped * i16::MAX as f32) as i16;
        pcm.extend_from_slice(&v.to_le_bytes());
    }

    let byte_rate = sample_rate * 2;
    let block_align: u16 = 2;
    let data_len = pcm.len() as u32;
    let riff_len = 36 + data_len;

    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_len.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&(sample_rate as u32).to_le_bytes());
    out.extend_from_slice(&(byte_rate as u32).to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(&pcm);
    out
}

// ---------------------------------------------------------------------------
// Tiny hand-rolled HTTP/1.1 (GET/health, POST/json) + WS-upgrade dispatch.
//
// A real HTTP crate (hyper) has no established usage pattern anywhere else in
// this codebase to mirror, whereas tokio-tungstenite's server-side accept_async
// already has one (appmage-streamd, client-side) and only needs a raw duplex
// stream -- so routing is done by peeking the request line (non-destructive:
// TcpStream::peek does not consume the socket buffer) before handing the
// still-untouched stream to either our own minimal parser or accept_async.
// ---------------------------------------------------------------------------

async fn serve<F, Fut>(port: u16, handler: F)
where
    F: Fn(TcpStream, String) -> Fut + Send + Sync + 'static + Clone,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap_or_else(|e| panic!("failed to bind 127.0.0.1:{port}: {e}"));

    loop {
        let (stream, _) = match listener.accept().await {
            Ok(v) => v,
            Err(err) => {
                eprintln!("[local-speech-server] accept error: {err}");
                continue;
            }
        };
        let handler = handler.clone();
        tokio::spawn(async move {
            let Some(head) = peek_head(&stream).await else { return };
            if !own_host::is_for_this_listener(&head, port) {
                respond_http(stream, 404, "text/plain", b"not found").await;
                return;
            }
            let path = head
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/")
                .to_string();
            handler(stream, path).await;
        });
    }
}

/// The request's header block, left unread in the socket; None when it does not arrive in time or is too long.
async fn peek_head(stream: &TcpStream) -> Option<String> {
    let mut buf = vec![0u8; 16 * 1024];
    for _ in 0..500 {
        let n = stream.peek(&mut buf).await.ok()?;
        if let Some(end) = find_subslice(&buf[..n], b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&buf[..end]).into_owned());
        }
        if n == 0 || n == buf.len() {
            return None;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    None
}

async fn read_http_request_body(stream: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "connection closed before headers completed",
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 64 * 1024 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "headers too large"));
        }
    }

    let header_text = String::from_utf8_lossy(&buf[..header_end]);
    let content_length: usize = header_text
        .lines()
        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);
    Ok(body)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

async fn respond_http(mut stream: TcpStream, status: u16, content_type: &str, body: &[u8]) {
    let status_text = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "Unknown",
    };
    let mut header = Vec::new();
    let _ = write!(
        header,
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    // The request body (if any, e.g. a POST) was already fully drained by
    // read_http_request_body before this is called for POST routes; GET
    // routes have no body to drain.
    let _ = stream.write_all(&header).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}
