use nix::sys::signal::{self, Signal};
use nix::unistd::Pid;
use serde::{Deserialize, Serialize};
use sherpa_onnx::{KeywordSpotter, KeywordSpotterConfig, OnlineStream};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::Command;
use tokio::sync::{broadcast, mpsc, watch};
use uuid::Uuid;

mod mww;
mod playback;

const SAMPLE_RATE: usize = 16000;
const FRAME_DURATION_MS: usize = 30; // 30ms WebRTC VAD frames
const SAMPLES_PER_FRAME: usize = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 480 samples = 960 bytes
const BYTES_PER_FRAME: usize = SAMPLES_PER_FRAME * 2;
const MAX_RING_BUFFER_SAMPLES: usize = 80000; // 5.0s max ring buffer capacity
/// The canceller's cleaned microphone (60-echo-cancel.conf); it runs only while something records from it.
const ECHO_CANCELLED_SOURCE: &str = "echo-cancel-source";
const DEFAULT_SOCKET_NAME: &str = "appmage-wakeword.sock";
const DEFAULT_SHERPA_MODEL_DIR: &str = "/usr/share/appmage/models/wakeword-sherpa";

fn resolve_model_dir(custom: Option<&str>) -> PathBuf {
    if let Some(c) = custom {
        return PathBuf::from(c);
    }
    let default_path = PathBuf::from(DEFAULT_SHERPA_MODEL_DIR);
    if default_path.exists() {
        return default_path;
    }
    for candidate in &[
        "mkosi.extra/usr/share/appmage/models/wakeword-sherpa",
        "../../../mkosi.extra/usr/share/appmage/models/wakeword-sherpa",
        "../../mkosi.extra/usr/share/appmage/models/wakeword-sherpa",
    ] {
        let p = PathBuf::from(candidate);
        if p.exists() {
            return p;
        }
    }
    default_path
}
const PRE_ROLL_SAMPLES: usize = SAMPLE_RATE / 3;
const TRAILING_SILENCE_SAMPLES: usize = SAMPLE_RATE / 3;

fn log_event(level: &str, event: &str, message: impl AsRef<str>) {
    let record = serde_json::json!({
        "level": level,
        "component": "appmage-wakeword-server",
        "event": event,
        "message": message.as_ref(),
    });
    let _ = writeln!(std::io::stderr(), "{record}");
}

fn default_keywords_score() -> f32 {
    2.2
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WakeWordConfig {
    pub enabled: bool,
    pub default_target: String,
    pub default_model_id: String,
    pub confidence_threshold: f32,
    #[serde(default = "default_keywords_score")]
    pub keywords_score: f32,
    pub cooldown_ms: u64,
    pub inference_stride_ms: u64,
    pub vad_mode: u8,
    pub vad_hangover_frames: usize,
    pub vad_min_speech_frames: usize,
    pub vad_energy_threshold: f32,
    pub audio_window_ms: u64,
    pub input_gain: f32,
    pub audio_source: String,
    pub custom_model_dir: Option<String>,
    pub keyword_routes: HashMap<String, String>,
    pub keyword_phrases: HashMap<String, String>,
    pub debug_logging: bool,
    pub server_url: String,
}

impl Default for WakeWordConfig {
    fn default() -> Self {
        let mut routes = HashMap::new();
        routes.insert("hey_appmage".to_string(), "assistant".to_string());
        routes.insert("hey_app_mage".to_string(), "assistant".to_string());
        routes.insert("appmage".to_string(), "assistant".to_string());
        routes.insert("app_mage".to_string(), "assistant".to_string());
        routes.insert("hey_assistant".to_string(), "assistant".to_string());
        routes.insert("assistant".to_string(), "assistant".to_string());
        routes.insert("hey_avatar".to_string(), "avatar".to_string());
        routes.insert("avatar".to_string(), "avatar".to_string());
        routes.insert("hey_ava_tar".to_string(), "avatar".to_string());
        routes.insert("ava_tar".to_string(), "avatar".to_string());

        let mut phrases = HashMap::new();
        phrases.insert("hey_appmage".to_string(), "HEY APPMAGE".to_string());
        phrases.insert("hey_app_mage".to_string(), "HEY APP MAGE".to_string());
        phrases.insert("appmage".to_string(), "APP MAGE".to_string());
        phrases.insert("app_mage".to_string(), "APP MAKE".to_string());
        phrases.insert("hey_assistant".to_string(), "HEY ASSISTANT".to_string());
        phrases.insert("assistant".to_string(), "ASSISTANT".to_string());
        phrases.insert("hey_avatar".to_string(), "HEY AVATAR".to_string());
        phrases.insert("avatar".to_string(), "AVATAR".to_string());
        phrases.insert("hey_ava_tar".to_string(), "HEY AVA TAR".to_string());
        phrases.insert("ava_tar".to_string(), "AVA TAR".to_string());

        Self {
            enabled: true,
            default_target: "assistant".to_string(),
            default_model_id: "sherpa-kws-en-v1".to_string(),
            confidence_threshold: 0.20,
            keywords_score: 2.8,
            cooldown_ms: 750,
            inference_stride_ms: 500,
            vad_mode: 2,
            vad_hangover_frames: 18,
            vad_min_speech_frames: 3,
            vad_energy_threshold: 0.010,
            audio_window_ms: 2500,
            input_gain: 1.0,
            audio_source: "default".to_string(),
            custom_model_dir: None,
            keyword_routes: routes,
            keyword_phrases: phrases,
            debug_logging: false,
            server_url: "http://127.0.0.1:7070".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WakeDetectedEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub target: String,
    #[serde(rename = "modelId")]
    pub model_id: String,
    pub confidence: f32,
    #[serde(rename = "activationId")]
    pub activation_id: String,
    pub timestamp: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusResponse {
    pub ok: bool,
    pub enabled: bool,
    pub is_listening: bool,
    pub has_model: bool,
    pub inhibitors: Vec<String>,
    pub config: WakeWordConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ClientCommand {
    #[serde(rename = "config")]
    UpdateConfig {
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(default)]
        confidence_threshold: Option<f32>,
        #[serde(default)]
        keywords_score: Option<f32>,
        #[serde(default)]
        cooldown_ms: Option<u64>,
        #[serde(default)]
        inference_stride_ms: Option<u64>,
        #[serde(default)]
        vad_mode: Option<u8>,
        #[serde(default)]
        vad_hangover_frames: Option<usize>,
        #[serde(default)]
        vad_min_speech_frames: Option<usize>,
        #[serde(default)]
        vad_energy_threshold: Option<f32>,
        #[serde(default)]
        audio_window_ms: Option<u64>,
        #[serde(default)]
        input_gain: Option<f32>,
        #[serde(default)]
        audio_source: Option<String>,
        #[serde(default)]
        default_target: Option<String>,
        #[serde(default)]
        default_model_id: Option<String>,
        #[serde(default)]
        custom_model_dir: Option<String>,
        #[serde(default)]
        keyword_routes: Option<HashMap<String, String>>,
        #[serde(default)]
        keyword_phrases: Option<HashMap<String, String>>,
        #[serde(default)]
        debug_logging: Option<bool>,
    },
    #[serde(rename = "status")]
    GetStatus,
    #[serde(rename = "simulate")]
    SimulateWake {
        #[serde(default = "default_assistant")]
        target: String,
        #[serde(default = "default_model")]
        model_id: String,
        #[serde(default = "default_confidence")]
        confidence: f32,
    },
    #[serde(rename = "inhibit")]
    AddInhibitor { reason: String },
    #[serde(rename = "uninhibit")]
    RemoveInhibitor { reason: String },
}

fn default_assistant() -> String {
    "assistant".to_string()
}
fn default_model() -> String {
    "hey_appmage".to_string()
}
fn default_confidence() -> f32 {
    0.95
}

fn sanitize_keyword_phrases(input: HashMap<String, String>) -> HashMap<String, String> {
    input
        .into_iter()
        .filter_map(|(id, phrase)| {
            let valid_id = !id.is_empty()
                && id.len() <= 48
                && id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
            let normalized = phrase
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_uppercase();
            let words = normalized.split_whitespace().count();
            let valid_phrase = (1..=6).contains(&words)
                && normalized.len() <= 64
                && normalized
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '\'');
            (valid_id && valid_phrase).then_some((id, normalized))
        })
        .take(32)
        .collect()
}

fn build_keyword_spec(
    model_dir: &std::path::Path,
    phrases: &HashMap<String, String>,
) -> Result<String, String> {
    let tokenizer = sentencepiece_rs::SentencePieceProcessor::open(model_dir.join("bpe.model"))
        .map_err(|error| format!("unable to load BPE tokenizer: {error}"))?;
    let mut entries = Vec::new();
    let mut ordered: Vec<_> = phrases.iter().collect();
    ordered.sort_by(|a, b| a.0.cmp(b.0));
    for (id, phrase) in ordered {
        let normalized = phrase.trim().to_uppercase();
        let pieces = tokenizer
            .encode(&normalized)
            .map_err(|error| format!("unable to tokenize '{phrase}': {error}"))?;
        if pieces.is_empty() || pieces.iter().any(|piece| piece == "<unk>") {
            return Err(format!(
                "wake phrase '{phrase}' is outside the model vocabulary"
            ));
        }
        entries.push(format!("{} @{}", pieces.join(" "), id));
    }
    if entries.is_empty() {
        return Err("no valid wake phrases configured".to_string());
    }
    Ok(entries.join("/"))
}

pub struct AudioRingBuffer {
    buffer: VecDeque<i16>,
    capacity: usize,
}

impl AudioRingBuffer {
    pub fn new(capacity: usize) -> Self {
        Self {
            buffer: VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    pub fn push_frame(&mut self, frame: &[i16], gain: f32) {
        for &sample in frame {
            let amplified = if (gain - 1.0).abs() > 0.001 {
                ((sample as f32) * gain).clamp(i16::MIN as f32, i16::MAX as f32) as i16
            } else {
                sample
            };
            if self.buffer.len() >= self.capacity {
                self.buffer.pop_front();
            }
            self.buffer.push_back(amplified);
        }
    }

    pub fn get_window(&self, sample_count: usize) -> Vec<i16> {
        let count = sample_count.min(self.buffer.len());
        let start = self.buffer.len() - count;
        self.buffer.iter().skip(start).copied().collect()
    }

    pub fn len(&self) -> usize {
        self.buffer.len()
    }

    pub fn clear(&mut self) {
        self.buffer.clear();
    }
}

pub struct VadGate {
    vad: webrtc_vad::Vad,
    energy_threshold: f32,
    hangover_frames: usize,
    min_speech_frames: usize,
    speech_count: usize,
    hangover_counter: usize,
}

impl VadGate {
    pub fn new(
        mode: u8,
        energy_threshold: f32,
        hangover_frames: usize,
        min_speech_frames: usize,
    ) -> Self {
        let vad_mode = match mode {
            0 => webrtc_vad::VadMode::Quality,
            1 => webrtc_vad::VadMode::LowBitrate,
            2 => webrtc_vad::VadMode::Aggressive,
            _ => webrtc_vad::VadMode::VeryAggressive,
        };
        Self {
            vad: webrtc_vad::Vad::new_with_rate_and_mode(
                webrtc_vad::SampleRate::Rate16kHz,
                vad_mode,
            ),
            energy_threshold,
            hangover_frames,
            min_speech_frames,
            speech_count: 0,
            hangover_counter: 0,
        }
    }

    pub fn update_params(
        &mut self,
        mode: u8,
        energy_threshold: f32,
        hangover_frames: usize,
        min_speech_frames: usize,
    ) {
        let vad_mode = match mode {
            0 => webrtc_vad::VadMode::Quality,
            1 => webrtc_vad::VadMode::LowBitrate,
            2 => webrtc_vad::VadMode::Aggressive,
            _ => webrtc_vad::VadMode::VeryAggressive,
        };
        self.vad.set_mode(vad_mode);
        self.energy_threshold = energy_threshold;
        self.hangover_frames = hangover_frames;
        self.min_speech_frames = min_speech_frames;
    }

    pub fn process_frame(&mut self, frame: &[i16], gain: f32) -> bool {
        let sum_sq: f64 = frame
            .iter()
            .map(|&s| {
                let amplified = ((s as f32) * gain).clamp(i16::MIN as f32, i16::MAX as f32);
                let norm = (amplified as f64) / 32768.0;
                norm * norm
            })
            .sum();
        let rms = (sum_sq / (frame.len() as f64)).sqrt() as f32;

        if rms < self.energy_threshold {
            self.speech_count = 0;
            if self.hangover_counter > 0 {
                self.hangover_counter -= 1;
                return true;
            }
            return false;
        }

        let is_voice = if (gain - 1.0).abs() > 0.01 {
            let amplified_frame: Vec<i16> = frame
                .iter()
                .map(|&s| ((s as f32) * gain).clamp(i16::MIN as f32, i16::MAX as f32) as i16)
                .collect();
            self.vad.is_voice_segment(&amplified_frame).unwrap_or(false)
        } else {
            self.vad.is_voice_segment(frame).unwrap_or(false)
        };

        if is_voice {
            self.speech_count += 1;
            if self.speech_count >= self.min_speech_frames {
                self.hangover_counter = self.hangover_frames;
                return true;
            }
        } else {
            self.speech_count = 0;
            if self.hangover_counter > 0 {
                self.hangover_counter -= 1;
                return true;
            }
        }

        false
    }
}

unsafe impl Send for VadGate {}
unsafe impl Sync for VadGate {}

#[derive(Debug)]
pub struct AudioDiagnostics {
    pub last_level_log: Instant,
    pub frames_processed: u64,
    pub peak_amplitude: i16,
    pub sum_squares: f64,
    pub speech_start_time: Option<Instant>,
}

impl Default for AudioDiagnostics {
    fn default() -> Self {
        Self {
            last_level_log: Instant::now(),
            frames_processed: 0,
            peak_amplitude: 0,
            sum_squares: 0.0,
            speech_start_time: None,
        }
    }
}

pub struct WakeWordManager {
    config: Arc<Mutex<WakeWordConfig>>,
    inhibitors: Arc<Mutex<Vec<String>>>,
    ring_buffer: Arc<Mutex<AudioRingBuffer>>,
    vad_gate: Arc<Mutex<VadGate>>,
    kw_model: Arc<Mutex<Option<SherpaWakeWordModel>>>,
    last_trigger: Arc<Mutex<Option<Instant>>>,
    speech_active: Arc<Mutex<bool>>,
    event_tx: broadcast::Sender<WakeDetectedEvent>,
    child_pid: Arc<Mutex<Option<u32>>>,
    /// The connection that configured this server. Without one the microphone stays closed: nobody would
    /// hear the wake word, and nobody could say that the screen is locked.
    owner: Arc<Mutex<Option<u64>>>,
    diag: Arc<Mutex<AudioDiagnostics>>,
    last_speech_time: Arc<Mutex<Option<Instant>>>,
    /// microWakeWord models (src/mww.rs), always fed; the phrases they cover are left out of sherpa.
    mww: Arc<Mutex<Option<mww::MwwDetector>>>,
    /// Held while models are loaded or unloaded: both kinds come and go together. An unload between the
    /// two halves of a load left sherpa loaded and the microWakeWord phrases heard by nobody.
    models_change: Arc<Mutex<()>>,
    /// Where the microWakeWord models and the TFLite library are (options, so a test can name its own).
    mww_dir: String,
    tflite_lib: String,
}

struct SherpaWakeWordModel {
    spotter: KeywordSpotter,
    stream: OnlineStream,
}

impl WakeWordManager {
    pub fn new(config: WakeWordConfig, event_tx: broadcast::Sender<WakeDetectedEvent>) -> Self {
        let vad_gate = VadGate::new(
            config.vad_mode,
            config.vad_energy_threshold,
            config.vad_hangover_frames,
            config.vad_min_speech_frames,
        );

        Self {
            config: Arc::new(Mutex::new(config)),
            inhibitors: Arc::new(Mutex::new(Vec::new())),
            ring_buffer: Arc::new(Mutex::new(AudioRingBuffer::new(MAX_RING_BUFFER_SAMPLES))),
            vad_gate: Arc::new(Mutex::new(vad_gate)),
            kw_model: Arc::new(Mutex::new(None)),
            last_trigger: Arc::new(Mutex::new(None)),
            speech_active: Arc::new(Mutex::new(false)),
            event_tx,
            child_pid: Arc::new(Mutex::new(None)),
            owner: Arc::new(Mutex::new(None)),
            diag: Arc::new(Mutex::new(AudioDiagnostics::default())),
            last_speech_time: Arc::new(Mutex::new(None)),
            mww: Arc::new(Mutex::new(None)),
            models_change: Arc::new(Mutex::new(())),
            mww_dir: env::var("APPMAGE_WAKEWORD_MWW_DIR").unwrap_or_else(|_| mww::DEFAULT_MWW_MODEL_DIR.to_string()),
            tflite_lib: env::var("APPMAGE_WAKEWORD_TFLITE").unwrap_or_else(|_| mww::DEFAULT_TFLITE_LIB.to_string()),
        }
    }

    /// `client` configured this server and is still connected.
    pub fn take_over(&self, client: u64) {
        *self.owner.lock().unwrap() = Some(client);
    }

    /// `client` is gone: when it was the one in charge, listening ends until the next one configures it.
    pub fn client_gone(&self, client: u64) {
        {
            let mut owner = self.owner.lock().unwrap();
            if *owner != Some(client) {
                return;
            }
            *owner = None;
        }
        self.kill_audio_child();
        self.unload_models();
    }

    pub fn is_active(&self) -> bool {
        if self.owner.lock().unwrap().is_none() {
            return false;
        }
        let cfg = self.config.lock().unwrap();
        let inhib = self.inhibitors.lock().unwrap();
        cfg.enabled && inhib.is_empty()
    }

    pub fn get_status(&self) -> StatusResponse {
        let cfg = self.config.lock().unwrap().clone();
        let inhib = self.inhibitors.lock().unwrap().clone();
        let has_model = self.kw_model.lock().unwrap().is_some() || self.mww.lock().unwrap().is_some();
        let active = cfg.enabled && inhib.is_empty() && self.owner.lock().unwrap().is_some();

        StatusResponse {
            ok: true,
            enabled: cfg.enabled,
            is_listening: active,
            has_model,
            inhibitors: inhib,
            config: cfg,
        }
    }

    pub fn add_inhibitor(&self, reason: String) {
        let mut inhib = self.inhibitors.lock().unwrap();
        if !inhib.contains(&reason) {
            inhib.push(reason);
        }
        drop(inhib);
        self.kill_audio_child();
        self.unload_models();
    }

    pub fn remove_inhibitor(&self, reason: &str) {
        let mut inhib = self.inhibitors.lock().unwrap();
        inhib.retain(|r| r != reason);
    }

    pub fn update_config(&self, patch: ClientCommand) {
        if let ClientCommand::UpdateConfig {
            enabled,
            confidence_threshold,
            keywords_score,
            cooldown_ms,
            inference_stride_ms,
            vad_mode,
            vad_hangover_frames,
            vad_min_speech_frames,
            vad_energy_threshold,
            audio_window_ms,
            input_gain,
            audio_source,
            default_target,
            default_model_id,
            custom_model_dir,
            keyword_routes,
            keyword_phrases,
            debug_logging,
        } = patch {
            let mut cfg = self.config.lock().unwrap();
            let mut reload_needed = false;

            if let Some(val) = enabled {
                cfg.enabled = val;
            }
            if let Some(val) = keywords_score {
                let clamped = val.clamp(1.0, 5.0);
                if (cfg.keywords_score - clamped).abs() > 0.01 {
                    cfg.keywords_score = clamped;
                    reload_needed = true;
                }
            }
            if let Some(val) = confidence_threshold {
                let clamped = val.clamp(0.05, 0.95);
                if (cfg.confidence_threshold - clamped).abs() > 0.01 {
                    cfg.confidence_threshold = clamped;
                    reload_needed = true;
                }
            }
            if let Some(val) = cooldown_ms {
                cfg.cooldown_ms = val.clamp(100, 5000);
            }
            if let Some(val) = inference_stride_ms {
                cfg.inference_stride_ms = val;
            }
            if let Some(val) = vad_mode {
                cfg.vad_mode = val.min(3);
            }
            if let Some(val) = vad_hangover_frames {
                cfg.vad_hangover_frames = val.clamp(1, 50);
            }
            if let Some(val) = vad_min_speech_frames {
                cfg.vad_min_speech_frames = val.clamp(1, 10);
            }
            if let Some(val) = vad_energy_threshold {
                cfg.vad_energy_threshold = val.clamp(0.001, 0.1);
            }
            if let Some(val) = audio_window_ms {
                cfg.audio_window_ms = val;
            }
            if let Some(val) = input_gain {
                cfg.input_gain = val.clamp(0.1, 5.0);
            }
            if let Some(val) = audio_source {
                if val.len() <= 256 {
                    cfg.audio_source = val;
                }
            }
            if let Some(val) = default_target {
                cfg.default_target = val;
            }
            if let Some(val) = default_model_id {
                cfg.default_model_id = val;
            }
            if let Some(val) = custom_model_dir {
                if cfg.custom_model_dir.as_deref() != Some(&val) {
                    cfg.custom_model_dir = Some(val);
                    reload_needed = true;
                }
            }
            if let Some(val) = keyword_phrases {
                let sanitized = sanitize_keyword_phrases(val);
                if !sanitized.is_empty() && sanitized != cfg.keyword_phrases {
                    cfg.keyword_phrases = sanitized;
                    reload_needed = true;
                }
            }
            if let Some(val) = keyword_routes {
                cfg.keyword_routes = val
                    .into_iter()
                    .filter(|(id, target)| {
                        cfg.keyword_phrases.contains_key(id)
                            && (target == "assistant" || target == "avatar")
                    })
                    .collect();
            }
            if let Some(val) = debug_logging {
                if cfg.debug_logging != val {
                    cfg.debug_logging = val;
                    reload_needed = true;
                }
            }

            let mut gate = self.vad_gate.lock().unwrap();
            gate.update_params(
                cfg.vad_mode,
                cfg.vad_energy_threshold,
                cfg.vad_hangover_frames,
                cfg.vad_min_speech_frames,
            );

            log_event(
                "info",
                "wake.config.updated",
                format!(
                    "Config updated: debugLogging={}, score={:.2}, threshold={:.2}, gain={:.2}, hangover={}, reloadNeeded={}",
                    cfg.debug_logging,
                    cfg.keywords_score,
                    cfg.confidence_threshold,
                    cfg.input_gain,
                    cfg.vad_hangover_frames,
                    reload_needed,
                ),
            );

            let is_disabled = !cfg.enabled;
            drop(cfg);

            if is_disabled {
                self.kill_audio_child();
                self.unload_models();
            } else if reload_needed || (self.kw_model.lock().unwrap().is_none() && self.mww.lock().unwrap().is_none()) {
                self.unload_models();
                self.load_models();
            }
        }
    }

    pub fn load_models(&self) {
        let _change = self.models_change.lock().unwrap();
        let (custom_dir, debug, threshold, score, phrases) = {
            let cfg = self.config.lock().unwrap();
            (
                cfg.custom_model_dir.clone(),
                cfg.debug_logging,
                cfg.confidence_threshold,
                cfg.keywords_score,
                cfg.keyword_phrases.clone(),
            )
        };

        // microWakeWord first: the phrases its models cover are not given to sherpa.
        let mut phrases = phrases;
        let (mww_dir, tflite) = (&self.mww_dir, &self.tflite_lib);
        let detector = if std::path::Path::new(mww_dir).is_dir() {
            match mww::MwwDetector::load(std::path::Path::new(tflite), std::path::Path::new(mww_dir)) {
                Ok(d) => {
                    for covered in d.covered_ids() {
                        phrases.remove(&covered);
                    }
                    log_event(
                        "info",
                        "wake.mww.loaded",
                        format!("Loaded microWakeWord models {:?} from {mww_dir}", d.keyword_ids()),
                    );
                    Some(d)
                }
                Err(error) => {
                    log_event("warn", "wake.mww.unavailable", format!("microWakeWord not used: {error}"));
                    None
                }
            }
        } else {
            None
        };
        *self.mww.lock().unwrap() = detector;
        if phrases.is_empty() {
            log_event("info", "wake.model.loaded", "Every wake phrase is covered by microWakeWord; sherpa not loaded");
            *self.kw_model.lock().unwrap() = None;
            return;
        }

        let dir = resolve_model_dir(custom_dir.as_deref());
        let mut config = KeywordSpotterConfig::default();
        config.model_config.transducer.encoder =
            Some(dir.join("encoder.int8.onnx").to_string_lossy().into_owned());
        config.model_config.transducer.decoder =
            Some(dir.join("decoder.onnx").to_string_lossy().into_owned());
        config.model_config.transducer.joiner =
            Some(dir.join("joiner.int8.onnx").to_string_lossy().into_owned());
        config.model_config.tokens = Some(dir.join("tokens.txt").to_string_lossy().into_owned());
        config.model_config.provider = Some("cpu".to_string());
        config.model_config.num_threads = 1;
        config.model_config.debug = debug;
        config.keywords_file = Some(dir.join("keywords.txt").to_string_lossy().into_owned());
        config.max_active_paths = 4;
        config.keywords_score = score.clamp(1.0, 5.0);
        config.keywords_threshold = threshold.clamp(0.05, 0.95);
        config.num_trailing_blanks = 1;

        let keyword_spec = match build_keyword_spec(&dir, &phrases) {
            Ok(spec) => spec,
            Err(error) => {
                log_event(
                    "error",
                    "wake.config.invalid",
                    format!("Invalid wake phrase configuration: {error}"),
                );
                return;
            }
        };
        if debug {
            log_event(
                "debug",
                "wake.grammar.spec",
                format!("Active keyword spec: {keyword_spec}"),
            );
        }
        let loaded = KeywordSpotter::create(&config).map(|spotter| {
            let stream = spotter.create_stream_with_keywords(&keyword_spec);
            SherpaWakeWordModel { spotter, stream }
        });
        if loaded.is_none() {
            log_event(
                "error",
                "wake.model.load_failed",
                format!("Failed to initialize streaming keyword spotter from {dir:?}"),
            );
        } else {
            log_event(
                "info",
                "wake.model.loaded",
                format!(
                    "Loaded streaming keyword spotter from {dir:?} (score: {:.2}, threshold: {:.2}, {} phrases)",
                    config.keywords_score,
                    config.keywords_threshold,
                    phrases.len()
                ),
            );
        }

        let mut model_lock = self.kw_model.lock().unwrap();
        *model_lock = loaded;
    }

    pub fn unload_models(&self) {
        let _change = self.models_change.lock().unwrap();
        let mut model_lock = self.kw_model.lock().unwrap();
        *model_lock = None;
        *self.mww.lock().unwrap() = None;
        let mut ring = self.ring_buffer.lock().unwrap();
        ring.clear();
        *self.speech_active.lock().unwrap() = false;
    }

    pub fn process_audio_chunk(&self, chunk: &[i16]) -> Option<WakeDetectedEvent> {
        if !self.is_active() {
            return None;
        }

        let (gain, cooldown_ms, routes, def_target, debug_logging) = {
            let cfg = self.config.lock().unwrap();
            (
                cfg.input_gain,
                cfg.cooldown_ms,
                cfg.keyword_routes.clone(),
                cfg.default_target.clone(),
                cfg.debug_logging,
            )
        };

        // 1. Calculate RMS energy and track diagnostics
        let sum_sq: f64 = chunk
            .iter()
            .map(|&s| {
                let amplified = ((s as f32) * gain).clamp(i16::MIN as f32, i16::MAX as f32);
                let norm = (amplified as f64) / 32768.0;
                norm * norm
            })
            .sum();
        let rms = (sum_sq / (chunk.len() as f64)).sqrt() as f32;
        let rms_dbfs = if rms > 1e-6 { 20.0 * rms.log10() } else { -120.0 };

        let (log_audio_level, avg_rms_dbfs, peak_ampl, frames_sec) = {
            let mut diag = self.diag.lock().unwrap();
            diag.frames_processed += 1;
            diag.sum_squares += sum_sq;
            for &sample in chunk {
                let abs = sample.abs();
                if abs > diag.peak_amplitude {
                    diag.peak_amplitude = abs;
                }
            }
            let now = Instant::now();
            if now.duration_since(diag.last_level_log) >= Duration::from_millis(1000) {
                let total_samples = (diag.frames_processed * SAMPLES_PER_FRAME as u64) as f64;
                let avg_rms = (diag.sum_squares / total_samples.max(1.0)).sqrt() as f32;
                let avg_dbfs = if avg_rms > 1e-6 { 20.0 * avg_rms.log10() } else { -120.0 };
                let peak = diag.peak_amplitude;
                let frames = diag.frames_processed;
                diag.last_level_log = now;
                diag.frames_processed = 0;
                diag.peak_amplitude = 0;
                diag.sum_squares = 0.0;
                (true, avg_dbfs, peak, frames)
            } else {
                (false, 0.0, 0, 0)
            }
        };

        if log_audio_level && debug_logging {
            log_event(
                "debug",
                "wake.audio.level",
                format!("Mic Audio: RMS {avg_rms_dbfs:.1} dBFS | Peak {peak_ampl}/32768 | Processing {frames_sec} fps"),
            );
        }

        // 2. Ingest audio into ring buffer
        {
            let mut ring = self.ring_buffer.lock().unwrap();
            ring.push_frame(chunk, gain);
        }

        // 2b. microWakeWord: fed every chunk (its streaming state needs continuous audio; ~0.2 %
        // of a core), independent of the speech gate below.
        let mww_hit = {
            let mut lock = self.mww.lock().unwrap();
            lock.as_mut().and_then(|d| {
                if (gain - 1.0).abs() < f32::EPSILON {
                    d.push(chunk)
                } else {
                    let scaled: Vec<i16> = chunk
                        .iter()
                        .map(|s| (*s as f32 * gain).clamp(-32768.0, 32767.0) as i16)
                        .collect();
                    d.push(&scaled)
                }
            })
        };
        if let Some((keyword, probability)) = mww_hit {
            let cooling = self
                .last_trigger
                .lock()
                .unwrap()
                .is_some_and(|prev| Instant::now().duration_since(prev) < Duration::from_millis(cooldown_ms));
            if !cooling {
                return Some(self.emit_detection(keyword, probability, &routes, def_target));
            }
        }

        // 3. VAD Gate check
        let is_voice_active = {
            let mut gate = self.vad_gate.lock().unwrap();
            gate.process_frame(chunk, gain)
        };

        let (speech_started, speech_ended) = {
            let mut speech_active = self.speech_active.lock().unwrap();
            let was_active = *speech_active;
            *speech_active = is_voice_active;
            (
                !was_active && is_voice_active,
                was_active && !is_voice_active,
            )
        };

        if speech_started {
            {
                let mut diag = self.diag.lock().unwrap();
                diag.speech_start_time = Some(Instant::now());
            }
            if debug_logging {
                log_event(
                    "debug",
                    "wake.vad.speech_start",
                    format!("Voice activity detected (RMS: {rms_dbfs:.1} dBFS)"),
                );
            }
        }

        if speech_ended {
            let duration_ms = {
                let mut diag = self.diag.lock().unwrap();
                diag.speech_start_time.take().map(|st| st.elapsed().as_millis()).unwrap_or(0)
            };
            if debug_logging {
                log_event(
                    "debug",
                    "wake.vad.speech_end",
                    format!("Voice activity ended (Speech duration: {duration_ms} ms)"),
                );
            }
        }

        // 4. Cooldown check
        {
            let last = self.last_trigger.lock().unwrap();
            if let Some(prev) = *last {
                if Instant::now().duration_since(prev) < Duration::from_millis(cooldown_ms) {
                    return None;
                }
            }
        }

        // 5. Feed audio continuously while voice is active, plus pre-roll on speech start.
        // As per sherpa-onnx best practices: DO NOT reset the spotter on every VAD speech start!
        // Resetting the stream on pauses erases the first word (e.g. "Hey") from memory.
        // Reset only occurs after a successful keyword detection or after prolonged inactivity (>2.5s).
        let detected_keyword: Option<String> = {
            let mut model_lock = self.kw_model.lock().unwrap();
            if let Some(ref mut model) = *model_lock {
                let should_reset = {
                    let mut last = self.last_speech_time.lock().unwrap();
                    let now = Instant::now();
                    let reset = match *last {
                        Some(prev) => now.duration_since(prev) > Duration::from_millis(2500),
                        None => true,
                    };
                    if is_voice_active {
                        *last = Some(now);
                    }
                    reset
                };

                if speech_started && should_reset {
                    if debug_logging {
                        log_event("debug", "wake.spotter.reset", "Resetting spotter stream after inactivity");
                    }
                    model.spotter.reset(&model.stream);
                    let pre_roll = self
                        .ring_buffer
                        .lock()
                        .unwrap()
                        .get_window(PRE_ROLL_SAMPLES);
                    let samples: Vec<f32> = pre_roll
                        .iter()
                        .map(|sample| (*sample as f32 * gain / 32768.0).clamp(-1.0, 1.0))
                        .collect();
                    model.stream.accept_waveform(SAMPLE_RATE as i32, &samples);
                }

                // If voice is active or just ended, feed the current chunk to advance transducer
                if is_voice_active || speech_ended {
                    let samples: Vec<f32> = chunk
                        .iter()
                        .map(|sample| (*sample as f32 * gain / 32768.0).clamp(-1.0, 1.0))
                        .collect();
                    model.stream.accept_waveform(SAMPLE_RATE as i32, &samples);
                }

                if speech_ended {
                    model
                        .stream
                        .accept_waveform(SAMPLE_RATE as i32, &vec![0.0; TRAILING_SILENCE_SAMPLES]);
                }

                let mut detected = None;
                while model.spotter.is_ready(&model.stream) {
                    model.spotter.decode(&model.stream);
                    if let Some(result) = model.spotter.get_result(&model.stream) {
                        if !result.keyword.is_empty() {
                            detected = Some(result.keyword.clone());
                            if debug_logging {
                                log_event(
                                    "debug",
                                    "wake.spotter.matched",
                                    format!("Spotter matched: keyword='{}', tokens='{}', json='{}'", result.keyword, result.tokens, result.json),
                                );
                            }
                            // Reset stream ONLY after a verified detection
                            model.spotter.reset(&model.stream);
                            *self.last_speech_time.lock().unwrap() = None;
                            break;
                        } else if debug_logging && (!result.tokens.is_empty() || (result.json.len() > 2 && result.json != "{}")) {
                            log_event(
                                "debug",
                                "wake.spotter.hypothesis",
                                format!("Spotter tokens: '{}', json: '{}'", result.tokens, result.json),
                            );
                        }
                    }
                }
                detected
            } else {
                None
            }
        };

        if let Some(keyword) = detected_keyword {
            return Some(self.emit_detection(keyword, 1.0, &routes, def_target));
        }

        None
    }

    fn emit_detection(
        &self,
        keyword: String,
        confidence: f32,
        routes: &HashMap<String, String>,
        def_target: String,
    ) -> WakeDetectedEvent {
        {
            let mut last_trig = self.last_trigger.lock().unwrap();
            *last_trig = Some(Instant::now());

            let target = routes.get(&keyword).cloned().unwrap_or(def_target);
            let activation_id = format!("wake-{}", Uuid::new_v4());
            let timestamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();

            log_event(
                "info",
                "wake.keyword.detected",
                format!("Keyword '{keyword}' activates '{target}' (confidence {confidence:.2}, id: {activation_id})"),
            );

            let event = WakeDetectedEvent {
                event_type: "wake".to_string(),
                target,
                model_id: keyword.clone(),
                confidence,
                activation_id,
                timestamp,
            };

            let _ = self.event_tx.send(event.clone());
            event
        }
    }

    pub fn kill_audio_child(&self) {
        let mut pid_lock = self.child_pid.lock().unwrap();
        if let Some(pid) = pid_lock.take() {
            let _ = signal::kill(Pid::from_raw(pid as i32), Signal::SIGKILL);
        }
    }
}

pub fn get_socket_path() -> PathBuf {
    if let Ok(runtime_dir) = env::var("XDG_RUNTIME_DIR") {
        PathBuf::from(runtime_dir).join(DEFAULT_SOCKET_NAME)
    } else {
        let uid = nix::unistd::getuid();
        PathBuf::from(format!("/run/user/{uid}")).join(DEFAULT_SOCKET_NAME)
    }
}

/// The source the wake word reads from. While the computer plays something and the person left the
/// microphone on "default", that is the echo-cancelled one; otherwise what they set.
fn capture_target(configured: &str, playing: bool) -> Option<String> {
    let default = configured.is_empty() || configured == "default";
    match (default, playing) {
        (true, true) => Some(ECHO_CANCELLED_SOURCE.to_string()),
        (true, false) => None,
        (false, _) => Some(configured.to_string()),
    }
}

/// One running `pw-record` and the frames it delivers. Dropping it ends the process.
struct Capture {
    target: Option<String>,
    child: tokio::process::Child,
    frames: mpsc::Receiver<[i16; SAMPLES_PER_FRAME]>,
}

impl Capture {
    fn start(target: Option<String>) -> std::io::Result<Self> {
        let mut cmd = Command::new("pw-record");
        cmd.arg("--raw")
            .arg("--rate")
            .arg(SAMPLE_RATE.to_string())
            .arg("--channels")
            .arg("1")
            .arg("--format")
            .arg("s16")
            .arg("--media-role")
            .arg("Production")
            .arg("--properties")
            .arg("application.name=appmage-wakeword-detection node.name=appmage-wakeword-capture media.role=Production");
        if let Some(ref target) = target {
            cmd.arg("--target").arg(target);
        }
        cmd.arg("-");
        cmd.stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let mut stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("pw-record has no output"))?;
        let (tx, frames) = mpsc::channel(16);
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buffer = [0u8; BYTES_PER_FRAME];
            loop {
                if let Err(err) = stdout.read_exact(&mut buffer).await {
                    if err.kind() != ErrorKind::UnexpectedEof {
                        log_event("error", "wake.capture.read_failed", format!("Audio stream read error: {err}"));
                    }
                    return;
                }
                let mut frame = [0i16; SAMPLES_PER_FRAME];
                for (sample, bytes) in frame.iter_mut().zip(buffer.chunks_exact(2)) {
                    *sample = i16::from_le_bytes([bytes[0], bytes[1]]);
                }
                if tx.send(frame).await.is_err() {
                    return;
                }
            }
        });
        Ok(Self { target, child, frames })
    }
}

/// The next frame of a capture that is being prepared; never returns when there is none.
async fn first_frame(next: &mut Option<Capture>) -> Option<[i16; SAMPLES_PER_FRAME]> {
    match next {
        Some(capture) => capture.frames.recv().await,
        None => std::future::pending().await,
    }
}

async fn run_audio_capture(manager: Arc<WakeWordManager>) {
    let (now_tx, now_rx) = watch::channel(false);
    let (held_tx, mut playing) = watch::channel(false);
    tokio::spawn(playback::watch_playback(now_tx));
    tokio::spawn(playback::follow(now_rx, held_tx));

    loop {
        if !manager.is_active() {
            manager.kill_audio_child();
            manager.unload_models();
            tokio::time::sleep(Duration::from_millis(300)).await;
            continue;
        }

        // Ensure models are loaded
        {
            let needs_load = manager.kw_model.lock().unwrap().is_none();
            if needs_load {
                manager.load_models();
            }
        }

        let configured = { manager.config.lock().unwrap().audio_source.clone() };
        let now_playing = *playing.borrow_and_update();
        let mut capture = match Capture::start(capture_target(&configured, now_playing)) {
            Ok(c) => c,
            Err(err) => {
                log_event(
                    "error",
                    "wake.capture.spawn_failed",
                    format!("Failed to spawn pw-record: {err}; retrying in 1s"),
                );
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        *manager.child_pid.lock().unwrap() = capture.child.id();

        // A capture that replaces the running one. The old one is read until the new one delivers,
        // so nothing said during the move is lost.
        let mut next: Option<Capture> = None;
        let start_time = Instant::now();
        while manager.is_active() {
            tokio::select! {
                frame = capture.frames.recv() => match frame {
                    Some(frame) => { manager.process_audio_chunk(&frame); }
                    None => break,
                },
                frame = first_frame(&mut next) => {
                    let replacement = next.take();
                    if let (Some(frame), Some(replacement)) = (frame, replacement) {
                        capture = replacement;
                        *manager.child_pid.lock().unwrap() = capture.child.id();
                        manager.process_audio_chunk(&frame);
                    }
                }
                Ok(()) = playing.changed() => {
                    let now_playing = *playing.borrow_and_update();
                    let wanted = capture_target(&configured, now_playing);
                    next = if wanted == capture.target {
                        None
                    } else {
                        log_event("info", "wake.capture.source", format!("Listening through {}", wanted.as_deref().unwrap_or("the microphone")));
                        Capture::start(wanted).ok()
                    };
                }
            }
        }

        drop(next);
        let _ = capture.child.kill().await;
        *manager.child_pid.lock().unwrap() = None;

        // Prevent spin-loops if pw-record exits immediately or PipeWire is not ready
        if start_time.elapsed() < Duration::from_secs(2) {
            tokio::time::sleep(Duration::from_secs(2)).await;
        } else {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

async fn handle_client(
    mut stream: UnixStream,
    manager: Arc<WakeWordManager>,
    mut event_rx: broadcast::Receiver<WakeDetectedEvent>,
    client: u64,
) {
    let (reader, mut writer) = stream.split();
    let mut buf_reader = BufReader::new(reader);
    let mut line = String::new();

    // Send initial status on connect
    let initial_status = manager.get_status();
    if let Ok(json) = serde_json::to_string(&initial_status) {
        let _ = writer.write_all(format!("{}\n", json).as_bytes()).await;
    }

    loop {
        tokio::select! {
            // Read incoming commands from client
            read_res = buf_reader.read_line(&mut line) => {
                match read_res {
                    Ok(0) => break, // Client disconnected
                    Ok(_) => {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            if let Ok(cmd) = serde_json::from_str::<ClientCommand>(trimmed) {
                                match cmd {
                                    ClientCommand::UpdateConfig { .. } => {
                                        manager.update_config(cmd);
                                        manager.take_over(client);
                                        let status = manager.get_status();
                                        if let Ok(json) = serde_json::to_string(&status) {
                                            let _ = writer.write_all(format!("{}\n", json).as_bytes()).await;
                                        }
                                    }
                                    ClientCommand::GetStatus => {
                                        let status = manager.get_status();
                                        if let Ok(json) = serde_json::to_string(&status) {
                                            let _ = writer.write_all(format!("{}\n", json).as_bytes()).await;
                                        }
                                    }
                                    ClientCommand::SimulateWake { target, model_id, confidence } => {
                                        let event = WakeDetectedEvent {
                                            event_type: "wake".to_string(),
                                            target,
                                            model_id,
                                            confidence,
                                            activation_id: format!("sim-wake-{}", Uuid::new_v4()),
                                            timestamp: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis(),
                                        };
                                        let _ = manager.event_tx.send(event);
                                    }
                                    ClientCommand::AddInhibitor { reason } => {
                                        manager.add_inhibitor(reason);
                                        let status = manager.get_status();
                                        if let Ok(json) = serde_json::to_string(&status) {
                                            let _ = writer.write_all(format!("{}\n", json).as_bytes()).await;
                                        }
                                    }
                                    ClientCommand::RemoveInhibitor { reason } => {
                                        manager.remove_inhibitor(&reason);
                                        let status = manager.get_status();
                                        if let Ok(json) = serde_json::to_string(&status) {
                                            let _ = writer.write_all(format!("{}\n", json).as_bytes()).await;
                                        }
                                    }
                                }
                            }
                        }
                        line.clear();
                    }
                    Err(_) => break,
                }
            }
            // Stream wake events to client
            event_res = event_rx.recv() => {
                match event_res {
                    Ok(event) => {
                        if let Ok(json) = serde_json::to_string(&event) {
                            if writer.write_all(format!("{}\n", json).as_bytes()).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn run_test_mic() -> Result<(), Box<dyn std::error::Error>> {
    eprintln!("=======================================================");
    eprintln!(" AppMageOS Wake-Word Microphone Live Test");
    eprintln!(" Say 'Hey Assistant', 'Hey AppMage', or 'Hey Avatar'");
    eprintln!(" Press Ctrl+C to exit.");
    eprintln!("=======================================================\n");

    let (event_tx, mut event_rx) = broadcast::channel::<WakeDetectedEvent>(32);
    let mut config = WakeWordConfig::default();
    config.debug_logging = true;
    let manager = Arc::new(WakeWordManager::new(config, event_tx));
    manager.take_over(0); // no session connects here; this run is the owner
    manager.load_models();

    let capture_mgr = manager.clone();
    tokio::spawn(async move {
        run_audio_capture(capture_mgr).await;
    });

    while let Ok(event) = event_rx.recv().await {
        eprintln!("\n🎯 >>> WAKE WORD DETECTED! Target: '{}' (Keyword: {}) <<<\n", event.target, event.model_id);
    }
    Ok(())
}

async fn run_test_wav(wav_path: &str) -> Result<(), Box<dyn std::error::Error>> {
    eprintln!("Testing WAV file: {wav_path}");
    let wave = sherpa_onnx::Wave::read(wav_path).ok_or("Failed to read WAV file")?;
    let (event_tx, mut event_rx) = broadcast::channel::<WakeDetectedEvent>(32);
    let mut config = WakeWordConfig::default();
    config.debug_logging = true;
    let manager = Arc::new(WakeWordManager::new(config, event_tx));
    manager.take_over(0); // no session connects here; this run is the owner
    manager.load_models();

    let samples = wave.samples();
    eprintln!("WAV: rate={}, samples={}", wave.sample_rate(), samples.len());
    let i16_samples: Vec<i16> = samples
        .iter()
        .map(|&s| (s * 32767.0).clamp(i16::MIN as f32, i16::MAX as f32) as i16)
        .collect();

    for chunk in i16_samples.chunks(SAMPLES_PER_FRAME) {
        if chunk.len() == SAMPLES_PER_FRAME {
            manager.process_audio_chunk(chunk);
        }
    }
    let tail = vec![0i16; SAMPLES_PER_FRAME * 10];
    for chunk in tail.chunks(SAMPLES_PER_FRAME) {
        manager.process_audio_chunk(chunk);
    }

    let mut detected = 0;
    while let Ok(event) = event_rx.try_recv() {
        eprintln!("🎯 Triggered: target='{}', keyword='{}'", event.target, event.model_id);
        detected += 1;
    }
    if detected == 0 {
        eprintln!("❌ No wake word detected in WAV file.");
    } else {
        eprintln!("✅ Total detections: {detected}");
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--test-mic") {
        return run_test_mic().await;
    }
    if let Some(pos) = args.iter().position(|a| a == "--test-wav") {
        if pos + 1 < args.len() {
            return run_test_wav(&args[pos + 1]).await;
        } else {
            eprintln!("Usage: appmage-wakeword-server --test-wav <file.wav>");
            return Ok(());
        }
    }

    let socket_path = get_socket_path();
    let runtime_dir = socket_path.parent().unwrap_or(&socket_path);
    let _ = fs::create_dir_all(runtime_dir);

    // Single-instance lock
    let lock_path = runtime_dir.join("appmage-wakeword.lock");
    let lock_file = match fs::OpenOptions::new()
        .write(true)
        .create(true)
        .open(&lock_path)
    {
        Ok(f) => f,
        Err(e) => {
            log_event(
                "error",
                "wake.lock.open_failed",
                format!("Failed to open lock file {lock_path:?}: {e}"),
            );
            return Ok(());
        }
    };
    use nix::fcntl::{FlockArg, flock};
    use std::os::unix::io::AsRawFd;
    if flock(lock_file.as_raw_fd(), FlockArg::LockExclusiveNonblock).is_err() {
        log_event(
            "info",
            "wake.instance.duplicate",
            format!("Another instance owns {lock_path:?}; exiting"),
        );
        return Ok(());
    }

    if socket_path.exists() {
        let _ = fs::remove_file(&socket_path);
    }

    let listener = UnixListener::bind(&socket_path)?;
    let _ = fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600));

    log_event(
        "info",
        "wake.manager.started",
        format!("Listening on Unix socket {socket_path:?}"),
    );

    let (event_tx, _) = broadcast::channel::<WakeDetectedEvent>(32);
    let manager = Arc::new(WakeWordManager::new(
        WakeWordConfig::default(),
        event_tx.clone(),
    ));

    // Spawn background audio capture worker
    let audio_mgr = manager.clone();
    tokio::spawn(async move {
        run_audio_capture(audio_mgr).await;
    });

    // Cleanup socket on SIGINT/SIGTERM
    let cleanup_path = socket_path.clone();
    let cleanup_mgr = manager.clone();
    tokio::spawn(async move {
        tokio::signal::ctrl_c().await.ok();
        log_event(
            "info",
            "wake.manager.stopped",
            "Shutting down and cleaning socket",
        );
        cleanup_mgr.kill_audio_child();
        let _ = fs::remove_file(&cleanup_path);
        std::process::exit(0);
    });

    // Accept client connections
    let mut clients: u64 = 0;
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                clients += 1;
                let client = clients;
                let mgr = manager.clone();
                let rx = event_tx.subscribe();
                tokio::spawn(async move {
                    handle_client(stream, mgr.clone(), rx, client).await;
                    mgr.client_gone(client);
                });
            }
            Err(err) => {
                log_event(
                    "error",
                    "wake.socket.accept_failed",
                    format!("Socket accept error: {err}"),
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_microphone_is_open_only_for_a_connected_and_unlocked_session() {
        let (tx, _rx) = broadcast::channel(4);
        let manager = WakeWordManager::new(WakeWordConfig::default(), tx);
        assert!(!manager.is_active(), "nobody configured it yet");
        manager.take_over(1);
        assert!(manager.is_active());
        manager.add_inhibitor("locked".into());
        manager.remove_inhibitor("voice-session");
        assert!(!manager.is_active(), "the end of a conversation doesn't lift the lock");
        manager.remove_inhibitor("locked");
        assert!(manager.is_active());
        manager.take_over(2);
        manager.client_gone(1);
        assert!(manager.is_active(), "an older connection ends later than the new one starts");
        manager.client_gone(2);
        assert!(!manager.is_active() && !manager.get_status().is_listening);
    }

    /// The start of a session: the capture loop, still without an owner, unloads while the first
    /// configuration is loading. Afterwards either both kinds of model are there or neither.
    #[test]
    fn an_unload_during_a_load_leaves_no_phrase_unheard() {
        let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let models = repo.join("mkosi.extra/usr/share/appmage/models/wakeword-mww");
        let lib = env::var_os("APPMAGE_WAKEWORD_TFLITE")
            .map(PathBuf::from)
            .unwrap_or_else(|| repo.join(".runtime/tflite-c/libtensorflowlite_c.so"));
        if !models.join("hey_appmage.tflite").exists() {
            eprintln!("skipped: no Hey AppMage model in this checkout");
            return;
        }
        assert!(lib.exists(), "{} is missing: run `just tflite-c` first", lib.display());
        let (tx, _rx) = broadcast::channel(4);
        let mut manager = WakeWordManager::new(WakeWordConfig::default(), tx);
        manager.mww_dir = models.to_string_lossy().into_owned();
        manager.tflite_lib = lib.to_string_lossy().into_owned();
        let manager = Arc::new(manager);
        let loading = manager.clone();
        let load = std::thread::spawn(move || loading.load_models());
        // microWakeWord is there first; sherpa is still loading.
        while manager.mww.lock().unwrap().is_none() {
            assert!(!load.is_finished() || manager.mww.lock().unwrap().is_some(), "the model did not load");
            std::thread::yield_now();
        }
        manager.unload_models();
        load.join().unwrap();
        let sherpa = manager.kw_model.lock().unwrap().is_some();
        let micro = manager.mww.lock().unwrap().is_some();
        assert_eq!(sherpa, micro, "sherpa loaded: {sherpa}, microWakeWord loaded: {micro}");
    }

    #[test]
    fn the_wake_word_reads_past_the_computers_own_sound() {
        assert_eq!(capture_target("default", false), None, "nothing plays: the microphone, no canceller");
        assert_eq!(capture_target("default", true).as_deref(), Some("echo-cancel-source"));
        assert_eq!(capture_target("", true).as_deref(), Some("echo-cancel-source"));
        assert_eq!(capture_target("usb-mic", true).as_deref(), Some("usb-mic"), "a source the person chose stays");
    }

    #[test]
    fn test_runtime_keyword_grammar_uses_stable_ids() {
        let model_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../mkosi.extra/usr/share/appmage/models/wakeword-sherpa");
        let phrases = WakeWordConfig::default().keyword_phrases;
        let spec = build_keyword_spec(&model_dir, &phrases).expect("default phrases must tokenize");
        assert!(spec.contains("@hey_appmage"));
        assert!(spec.contains("@hey_assistant"));
        assert!(spec.contains("@hey_avatar"));
    }

    #[test]
    fn test_shipped_streaming_model_loads() {
        let model_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../mkosi.extra/usr/share/appmage/models/wakeword-sherpa");
        let mut config = WakeWordConfig::default();
        config.custom_model_dir = Some(model_dir.to_string_lossy().into_owned());
        let (tx, _) = broadcast::channel(16);
        let manager = WakeWordManager::new(config, tx);
        manager.load_models();
        assert!(
            manager.get_status().has_model,
            "shipped Sherpa model must initialize"
        );

        let patch: ClientCommand = serde_json::from_value(serde_json::json!({
            "type": "config",
            "keywordPhrases": { "call_nova": "Hey Nova" },
            "keywordRoutes": { "call_nova": "avatar" }
        }))
        .expect("runtime configuration must deserialize");
        manager.update_config(patch);
        let status = manager.get_status();
        assert!(
            status.has_model,
            "runtime grammar update must reload the model immediately"
        );
        assert_eq!(
            status.config.keyword_phrases.get("call_nova"),
            Some(&"HEY NOVA".to_string())
        );
    }

    #[test]
    fn test_vad_silence_rejection() {
        let mut gate = VadGate::new(1, 0.005, 15, 2);
        let silence = vec![0i16; 480];
        assert!(!gate.process_frame(&silence, 1.0));
    }

    #[test]
    fn test_audio_ring_buffer() {
        let mut ring = AudioRingBuffer::new(48000);
        let frame = vec![100i16; 480];
        ring.push_frame(&frame, 1.0);
        assert_eq!(ring.len(), 480);
        let window = ring.get_window(480);
        assert_eq!(window.len(), 480);
        assert_eq!(window[0], 100);
    }

    #[test]
    fn test_inhibitor_and_zero_cost_disable() {
        let (tx, _) = broadcast::channel(16);
        let manager = WakeWordManager::new(WakeWordConfig::default(), tx);
        manager.take_over(1);
        assert!(manager.is_active());

        manager.add_inhibitor("audio-focus".to_string());
        assert!(!manager.is_active());

        manager.remove_inhibitor("audio-focus");
        assert!(manager.is_active());
    }

    #[test]
    fn test_tokenize_phrases() {
        let dir = resolve_model_dir(None);
        let tokenizer = sentencepiece_rs::SentencePieceProcessor::open(dir.join("bpe.model")).unwrap();
        for p in &[
            "HEY APPMAGE",
            "Hey AppMage",
            "Hey Assistant",
            "Hey Avatar",
            "Avatar",
            "AppMage",
        ] {
            let pieces = tokenizer.encode(p).unwrap();
            eprintln!("Phrase: '{p}' -> {:?}", pieces);
        }
    }
}
