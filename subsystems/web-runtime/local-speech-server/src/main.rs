//! Per-user local speech runner. See PROTOCOL.md for the wire contract.
mod listen;
mod moonshine;
mod phonon;
mod probe;
mod socket;
use socket::serve;
use std::os::fd::AsRawFd;
use std::time::Duration;
use tokio::net::UnixStream as Connection;

use serde::{Deserialize, Serialize};
use sherpa_onnx::{
    GenerationConfig, OfflineModelConfig, OfflineMoonshineModelConfig, OfflineRecognizer,
    OfflineRecognizerConfig, OfflineTts, OfflineTtsConfig, OfflineTtsKokoroModelConfig,
    OfflineTtsModelConfig, OfflineTtsVitsModelConfig, SileroVadModelConfig, VadModelConfig,
    VoiceActivityDetector,
};
use std::io::Write;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SAMPLE_RATE: i32 = 16000;

/// Bundled with the OS image like the wakeword model (mkosi.extra), not
/// download-managed like the LLM/embed/STT/TTS catalog entries -- VAD is
/// shared low-level infra, not a user-selectable "model", matching how
/// wakeword-server bundles its own sherpa-onnx model directory.
const DEFAULT_VAD_MODEL: &str = "/usr/share/appmage/models/silero-vad/silero_vad.onnx";

#[derive(Debug, Clone)]
struct Args {
    socket: std::path::PathBuf,
    phonon: Option<String>,
    moonshine: Option<String>,
    size: String,
    threads: usize,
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
    /// The folder of an unpacked Kokoro v1.0 archive.
    kokoro_dir: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Stt,
    Tts,
}

fn parse_args() -> Args {
    let mut moonshine = None;
    let mut size = String::from("small");
    let mut requested = None;
    let mut phonon = None;
    let mut threads = 1;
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
    let mut kokoro_dir = None;

    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = || it.next().expect("missing value for argument");
        match arg.as_str() {
            "--moonshine-dir" => moonshine = Some(val()),
            "--moonshine-size" => size = val(),
            "--socket" => requested = Some(val()),
            "--phonon-dir" => phonon = Some(val()),
            "--threads" => threads = val().parse().expect("invalid threads"),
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
            "--kokoro-dir" => kokoro_dir = Some(val()),
            other => panic!("unknown argument '{other}'"),
        }
    }

    assert!((1..=2).contains(&threads));
    let kind = if mode == Some(Mode::Stt) {
        "stt"
    } else {
        "tts"
    };
    Args {
        socket: socket::path(kind, requested).expect("private speech socket required"),
        phonon,
        threads,
        moonshine,
        size,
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
        kokoro_dir,
    }
}

// Native graph construction and voice conditioning leave large temporary
// CPU buffers. Return unoccupied pages between utterances, off the audio path.
struct ReleaseScratch;
impl Drop for ReleaseScratch {
    fn drop(&mut self) {
        #[cfg(target_env = "gnu")]
        // SAFETY: glibc trim is thread-safe and has no pointer arguments.
        unsafe {
            libc::malloc_trim(0);
        }
    }
}
fn main() {
    // SAFETY: scalar arguments only. Keep sparse model buffers on ordinary pages
    // in this runner. Speech still works if the kernel refuses the request.
    #[cfg(target_os = "linux")]
    unsafe {
        libc::prctl(libc::PR_SET_THP_DISABLE, 1usize, 0usize, 0usize, 0usize);
    }
    let args = parse_args();
    // SAFETY: no runtime, native model or worker thread has been started.
    unsafe {
        std::env::set_var("MOONSHINE_ORT_SINGLE_THREAD", args.threads.to_string());
    }
    if args.phonon.is_some() {
        xn::utils::set_num_threads(args.threads);
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(run(args));
}
async fn run(args: Args) {
    match args.mode {
        Mode::Stt => run_stt_server(args).await,
        Mode::Tts => run_tts_server(args).await,
    }
}

// ---------------------------------------------------------------------------
// STT
// ---------------------------------------------------------------------------

// Streaming uses its own detector. Legacy batch models keep Silero.
async fn run_stt_server(args: Args) {
    if let Some(dir) = args.moonshine {
        let Ok(model) = moonshine::Model::load(&dir, &args.size) else {
            return probe::unavailable(args.socket).await;
        };
        let model = Arc::new(model);
        drop(ReleaseScratch);
        let test = probe::Probe::default();
        let slot = Arc::new(tokio::sync::Semaphore::new(1));
        return serve(args.socket, move |stream, path| {
            let model = model.clone();
            let slot = slot.clone();
            let test = test.clone();
            async move {
                match path.as_str() {
                    "/health" => test.health(stream).await,
                    "/v1/self-check" => {
                        test.run(stream, "stt", slot, move |_| probe::listen(&model))
                            .await
                    }
                    "/v1/stt" => {
                        listen::serve(stream, listen::Engine::Streaming(model), slot).await
                    }
                    _ => {
                        respond_http(
                            stream,
                            404,
                            "application/json",
                            br#"{"error":"unknown route"}"#,
                        )
                        .await
                    }
                }
            }
        })
        .await;
    }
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
    let Some(recognizer) = OfflineRecognizer::create(&recognizer_config) else {
        return probe::unavailable(args.socket).await;
    };
    let recognizer = Arc::new(recognizer);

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

    let slot = Arc::new(tokio::sync::Semaphore::new(1));
    serve(args.socket, move |stream, path| {
        let slot = slot.clone();
        let recognizer = Arc::clone(&recognizer);
        let vad_config = vad_config.clone();
        async move {
            if path == "/health" {
                respond_http(stream, 200, "text/plain", b"ok").await;
            } else if path.starts_with("/v1/stt") {
                listen::serve(
                    stream,
                    listen::Engine::Offline(recognizer, vad_config),
                    slot,
                )
                .await;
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
    #[serde(rename = "error")]
    Error { code: &'static str },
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

fn decode_front_segment(recognizer: &OfflineRecognizer, vad: &VoiceActivityDetector) -> String {
    let segment = vad.front().expect("caller checked vad.is_empty() first");
    let offline_stream = recognizer.create_stream();
    offline_stream.accept_waveform(SAMPLE_RATE, segment.samples());
    recognizer.decode(&offline_stream);
    offline_stream
        .get_result()
        .map(|r| r.text)
        .unwrap_or_default()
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

/// The American English voices of Kokoro v1.0 (the lexicon loaded below is American), in the order of the model's speaker numbers (its speaker_names).
const KOKORO_VOICES: [&str; 20] = [
    "af_alloy",
    "af_aoede",
    "af_bella",
    "af_heart",
    "af_jessica",
    "af_kore",
    "af_nicole",
    "af_nova",
    "af_river",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_echo",
    "am_eric",
    "am_fenrir",
    "am_liam",
    "am_michael",
    "am_onyx",
    "am_puck",
    "am_santa",
];
/// The voice the model's authors list first and grade highest.
const KOKORO_DEFAULT_VOICE: &str = "af_heart";

/// The speaker number of a voice name; the default voice for no name or one this model doesn't have.
fn kokoro_voice(name: Option<&str>) -> i32 {
    let number = |wanted: &str| KOKORO_VOICES.iter().position(|voice| *voice == wanted);
    name.and_then(number)
        .or_else(|| number(KOKORO_DEFAULT_VOICE))
        .unwrap_or(0) as i32
}

fn kokoro_config(dir: &str) -> OfflineTtsKokoroModelConfig {
    let file = |name: &str| Some(format!("{dir}/{name}"));
    OfflineTtsKokoroModelConfig {
        model: file("model.int8.onnx"),
        voices: file("voices.bin"),
        tokens: file("tokens.txt"),
        data_dir: file("espeak-ng-data"),
        lexicon: file("lexicon-us-en.txt"),
        ..OfflineTtsKokoroModelConfig::default()
    }
}

/// Kokoro is too slow for speech on one core; half of them leaves room for everything else.
fn tts_threads() -> i32 {
    (std::thread::available_parallelism().map_or(2, |cores| cores.get()) / 2).clamp(1, 4) as i32
}

async fn run_tts_server(args: Args) {
    if let Some(dir) = args.phonon {
        let voice = match phonon::Voice::load(&dir, args.threads) {
            Ok(v) => Arc::new(v),
            Err(_) => return probe::unavailable(args.socket).await,
        };
        drop(ReleaseScratch);
        let test = probe::Probe::default();
        return serve(args.socket, move |stream, path| {
            let voice = voice.clone();
            let test = test.clone();
            async move {
                match path.as_str() {
                    "/health" => test.health(stream).await,
                    "/v1/self-check" => {
                        test.run(stream, "tts", voice.slot.clone(), move |start| {
                            voice.measure(start)
                        })
                        .await
                    }
                    "/v1/audio/speech" => match request(stream).await {
                        Some((stream, req)) => voice.handle(stream, req).await,
                        None => (),
                    },
                    _ => {
                        respond_http(
                            stream,
                            404,
                            "application/json",
                            br#"{"error":"unknown route"}"#,
                        )
                        .await
                    }
                }
            }
        })
        .await;
    }
    let model = match &args.kokoro_dir {
        Some(dir) => OfflineTtsModelConfig {
            kokoro: kokoro_config(dir),
            num_threads: tts_threads(),
            ..OfflineTtsModelConfig::default()
        },
        None => OfflineTtsModelConfig {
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
    };
    let config = OfflineTtsConfig {
        model,
        ..OfflineTtsConfig::default()
    };
    let kokoro = args.kokoro_dir.is_some();

    let Some(tts) = OfflineTts::create(&config) else {
        return probe::unavailable(args.socket).await;
    };
    let tts = Arc::new(tts);
    let cancel = tokio::sync::watch::channel(()).0;
    let slot = Arc::new(tokio::sync::Semaphore::new(1));
    serve(args.socket, move |stream, path| {
        let cancel = cancel.clone();
        let slot = slot.clone();
        let tts = Arc::clone(&tts);
        async move {
            if path == "/health" {
                respond_http(stream, 200, "text/plain", b"ok").await;
            } else if path.starts_with("/v1/audio/speech") {
                let Some((stream, req)) = request(stream).await else { return };
                if req.stream {
                    return respond_http(stream, 400, "application/json", br#"{"error":"stream unavailable"}"#).await;
                }
                cancel.send_replace(());
                let mut stop = cancel.subscribe();
                tokio::select! {
                    _ = stop.changed() => (),
                    _ = tokio::time::timeout(Duration::from_secs(120), handle_tts_http(stream, tts, kokoro, req, slot)) => (),
                }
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
    voice: Option<String>,
    speed: Option<f32>,
    #[serde(default)]
    stream: bool,
    #[serde(default)]
    busy: bool,
    #[serde(default)]
    warmup: bool,
}

async fn request(mut stream: Connection) -> Option<(Connection, TtsRequest)> {
    if let Ok(Ok(bytes)) =
        tokio::time::timeout(Duration::from_secs(5), read_http_request_body(&mut stream)).await
    {
        if let Ok(req) = serde_json::from_slice::<TtsRequest>(&bytes) {
            if !req.text.trim().is_empty() && req.text.len() <= 8192 {
                return Some((stream, req));
            }
        }
    }
    respond_http(
        stream,
        400,
        "application/json",
        br#"{"error":"invalid request"}"#,
    )
    .await;
    None
}

async fn handle_tts_http(
    stream: Connection,
    tts: Arc<OfflineTts>,
    kokoro: bool,
    req: TtsRequest,
    slot: Arc<tokio::sync::Semaphore>,
) {
    let Ok(Ok(permit)) = tokio::time::timeout(Duration::from_secs(5), slot.acquire_owned()).await
    else {
        return respond_http(stream, 503, "application/json", br#"{"error":"busy"}"#).await;
    };
    let gen_config = GenerationConfig {
        speed: req.speed.unwrap_or(1.0),
        // Piper models have one voice.
        sid: if kokoro {
            kokoro_voice(req.voice.as_deref())
        } else {
            0
        },
        ..GenerationConfig::default()
    };

    let wav = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let audio =
            tts.generate_with_config(&req.text, &gen_config, None::<fn(&[f32], f32) -> bool>);
        // GeneratedAudio wraps a raw C pointer (not Send) -- pull the encoded WAV bytes
        // out of it and drop it before the .await below, so the await doesn't have to
        // hold a non-Send value live across a suspend point.
        audio.map(|audio| encode_wav(audio.samples(), audio.sample_rate()))
    })
    .await
    .ok()
    .flatten();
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
    wav_from_pcm(phonon::pcm(samples), sample_rate)
}
fn wav_from_pcm(pcm: Vec<u8>, sample_rate: i32) -> Vec<u8> {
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

/// The request's header block, left unread in the socket; None when it does not arrive in time or is too long.
async fn peek_head(stream: &Connection) -> Option<String> {
    let mut buf = vec![0u8; 16 * 1024];
    for _ in 0..500 {
        stream.readable().await.ok()?;
        let n = match stream.try_io(tokio::io::Interest::READABLE, || {
            // SAFETY: the stream owns the fd and buf is writable for its entire length.
            let n = unsafe {
                libc::recv(
                    stream.as_raw_fd(),
                    buf.as_mut_ptr().cast(),
                    buf.len(),
                    libc::MSG_PEEK,
                )
            };
            if n < 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(n as usize)
            }
        }) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
            Err(_) => return None,
        };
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

async fn read_http_request_body(stream: &mut Connection) -> std::io::Result<Vec<u8>> {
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
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "headers too large",
            ));
        }
    }

    let header_text = String::from_utf8_lossy(&buf[..header_end]);
    let content_length: usize = header_text
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(|v| v.trim().to_string())
        })
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    if content_length > 65536 {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);
    Ok(body)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

async fn respond_http(mut stream: Connection, status: u16, content_type: &str, body: &[u8]) {
    let status_text = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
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
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        let _ = stream.write_all(&header).await;
        let _ = stream.write_all(body).await;
        let _ = stream.shutdown().await;
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::kokoro_voice;

    #[test]
    fn a_voice_name_is_the_models_speaker_number() {
        assert_eq!(kokoro_voice(Some("af_alloy")), 0);
        assert_eq!(kokoro_voice(Some("am_adam")), 11);
        assert_eq!(kokoro_voice(Some("am_santa")), 19);
        for unnamed in [None, Some("default"), Some("")] {
            assert_eq!(kokoro_voice(unnamed), 3, "af_heart");
        }
    }
}
