//! microWakeWord detection (2026-12-04): a trained streaming model per wake phrase, the way
//! ESPHome and pymicro-wakeword run them. 10 ms of 16 kHz audio -> 40 frontend features (the
//! TFLite-Micro audio frontend, compiled from csrc/ by build.rs); every `stride` feature frames
//! -> one model invoke; the mean of the last `window` probabilities above `cutoff` -> detection.
//!
//! Cost: about 0.2 % of one core, always on (no speech gate needed). Measured against the
//! sherpa keyword spotter's 13-15 % during speech.
//!
//! The TFLite C library is opened at runtime (dlopen), so the daemon builds and runs without
//! it and falls back to sherpa when it or a model is missing. The library is built from pinned
//! TensorFlow source in a pinned container (mkosi.custom-packages/tflite-c) and
//! installed by build-os.sh; nothing prebuilt ships. The model itself is made by
//! scripts/wakeword-training/ from inputs that allow commercial use and redistribution.

use serde::Deserialize;
use std::collections::VecDeque;
use std::ffi::{CString, c_char, c_int, c_void};
use std::path::{Path, PathBuf};

pub const DEFAULT_MWW_MODEL_DIR: &str = "/usr/share/appmage/models/wakeword-mww";
pub const DEFAULT_TFLITE_LIB: &str = "/usr/lib/appmage/wakeword/libtensorflowlite_c.so";
const FEATURES: usize = 40;
const CHUNK: usize = 160; // 10 ms at 16 kHz
/// After a detection, ignore this many invokes (about 1.5 s at 30 ms each): one per utterance.
const REFRACTORY_INVOKES: usize = 50;

#[repr(C)]
#[derive(Clone, Copy)]
struct QuantParams {
    scale: f32,
    zero_point: i32,
}

type Ptr = *mut c_void;

unsafe extern "C" {
    fn dlopen(filename: *const c_char, flag: c_int) -> Ptr;
    fn dlsym(handle: Ptr, symbol: *const c_char) -> Ptr;
    fn dlerror() -> *const c_char;

    fn mww_frontend_new() -> Ptr;
    fn mww_frontend_process(h: Ptr, s: *const i16, n: usize, out: *mut u16, read: *mut usize) -> c_int;
    fn mww_frontend_free(h: Ptr);
}
const RTLD_NOW: c_int = 2;

/// The TFLite C API functions this module uses, resolved from the shared library.
struct TfLite {
    model_create_from_file: unsafe extern "C" fn(*const c_char) -> Ptr,
    model_delete: unsafe extern "C" fn(Ptr),
    options_create: unsafe extern "C" fn() -> Ptr,
    options_set_num_threads: unsafe extern "C" fn(Ptr, i32),
    options_delete: unsafe extern "C" fn(Ptr),
    interpreter_create: unsafe extern "C" fn(Ptr, Ptr) -> Ptr,
    interpreter_delete: unsafe extern "C" fn(Ptr),
    allocate_tensors: unsafe extern "C" fn(Ptr) -> c_int,
    invoke: unsafe extern "C" fn(Ptr) -> c_int,
    input_tensor: unsafe extern "C" fn(Ptr, i32) -> Ptr,
    output_tensor: unsafe extern "C" fn(Ptr, i32) -> Ptr,
    tensor_dim: unsafe extern "C" fn(Ptr, i32) -> i32,
    tensor_data: unsafe extern "C" fn(Ptr) -> Ptr,
    tensor_quant: unsafe extern "C" fn(Ptr) -> QuantParams,
}

unsafe impl Send for TfLite {}
unsafe impl Sync for TfLite {}

impl TfLite {
    fn open(path: &Path) -> Result<Self, String> {
        let c = CString::new(path.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        let handle = unsafe { dlopen(c.as_ptr(), RTLD_NOW) };
        if handle.is_null() {
            let err = unsafe { dlerror() };
            let msg = if err.is_null() { "unknown".to_string() } else { unsafe { std::ffi::CStr::from_ptr(err) }.to_string_lossy().into_owned() };
            return Err(format!("cannot open {}: {msg}", path.display()));
        }
        macro_rules! sym {
            ($name:literal) => {{
                let n = CString::new($name).unwrap();
                let p = unsafe { dlsym(handle, n.as_ptr()) };
                if p.is_null() {
                    return Err(format!("{} has no symbol {}", path.display(), $name));
                }
                unsafe { std::mem::transmute::<Ptr, _>(p) }
            }};
        }
        Ok(TfLite {
            model_create_from_file: sym!("TfLiteModelCreateFromFile"),
            model_delete: sym!("TfLiteModelDelete"),
            options_create: sym!("TfLiteInterpreterOptionsCreate"),
            options_set_num_threads: sym!("TfLiteInterpreterOptionsSetNumThreads"),
            options_delete: sym!("TfLiteInterpreterOptionsDelete"),
            interpreter_create: sym!("TfLiteInterpreterCreate"),
            interpreter_delete: sym!("TfLiteInterpreterDelete"),
            allocate_tensors: sym!("TfLiteInterpreterAllocateTensors"),
            invoke: sym!("TfLiteInterpreterInvoke"),
            input_tensor: sym!("TfLiteInterpreterGetInputTensor"),
            output_tensor: sym!("TfLiteInterpreterGetOutputTensor"),
            tensor_dim: sym!("TfLiteTensorDim"),
            tensor_data: sym!("TfLiteTensorData"),
            tensor_quant: sym!("TfLiteTensorQuantizationParams"),
        })
    }
}

/// ESPHome's model manifest (the `micro` part is what detection needs).
#[derive(Debug, Deserialize)]
struct Manifest {
    wake_word: String,
    model: String,
    micro: Micro,
    /// AppMage: the keyword id reported on detection (routes to a target); default from the file name.
    #[serde(default)]
    keyword_id: Option<String>,
    /// AppMage: sherpa keyword ids this model replaces (they are left out of sherpa's spotter).
    #[serde(default)]
    covers: Vec<String>,
}
#[derive(Debug, Deserialize)]
struct Micro {
    probability_cutoff: f32,
    sliding_window_size: usize,
}

/// One streaming model with its own frontend and smoothing state.
pub struct MwwModel {
    pub keyword_id: String,
    pub covers: Vec<String>,
    pub wake_word: String,
    pub cutoff: f32,
    window: usize,
    tf: std::sync::Arc<TfLite>,
    model: Ptr,
    opts: Ptr,
    interp: Ptr,
    input: Ptr,
    output: Ptr,
    in_q: QuantParams,
    out_q: QuantParams,
    stride: usize,
    frontend: Ptr,
    frames: Vec<i8>,
    probs: VecDeque<f32>,
    refractory: usize,
    pending: Vec<i16>,
    /// Every raw (quantized) model output, for the bit-exact library check in the tests.
    #[cfg(test)]
    trace: Vec<u8>,
}

unsafe impl Send for MwwModel {}

impl MwwModel {
    fn load(tf: std::sync::Arc<TfLite>, manifest_path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(manifest_path).map_err(|e| format!("{}: {e}", manifest_path.display()))?;
        let m: Manifest = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", manifest_path.display()))?;
        let dir = manifest_path.parent().unwrap_or(Path::new("."));
        let model_path = dir.join(&m.model);
        let keyword_id = m.keyword_id.clone().unwrap_or_else(|| {
            manifest_path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
        });
        let c = CString::new(model_path.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        unsafe {
            let model = (tf.model_create_from_file)(c.as_ptr());
            if model.is_null() {
                return Err(format!("cannot load model {}", model_path.display()));
            }
            let opts = (tf.options_create)();
            (tf.options_set_num_threads)(opts, 1);
            let interp = (tf.interpreter_create)(model, opts);
            if interp.is_null() || (tf.allocate_tensors)(interp) != 0 {
                if !interp.is_null() { (tf.interpreter_delete)(interp); }
                (tf.options_delete)(opts);
                (tf.model_delete)(model);
                return Err(format!("cannot prepare model {}", model_path.display()));
            }
            let input = (tf.input_tensor)(interp, 0);
            let output = (tf.output_tensor)(interp, 0);
            let stride = (tf.tensor_dim)(input, 1).max(1) as usize;
            let frontend = mww_frontend_new();
            if frontend.is_null() {
                (tf.interpreter_delete)(interp);
                (tf.options_delete)(opts);
                (tf.model_delete)(model);
                return Err("cannot create the audio frontend".to_string());
            }
            let mut covers = m.covers.clone();
            covers.push(keyword_id.clone());
            Ok(MwwModel {
                keyword_id,
                covers,
                wake_word: m.wake_word,
                cutoff: m.micro.probability_cutoff,
                window: m.micro.sliding_window_size.max(1),
                in_q: (tf.tensor_quant)(input),
                out_q: (tf.tensor_quant)(output),
                tf,
                model, opts, interp, input, output, stride, frontend,
                frames: Vec::with_capacity(stride * FEATURES),
                probs: VecDeque::new(),
                refractory: 0,
                pending: Vec::with_capacity(CHUNK * 2),
                #[cfg(test)]
                trace: Vec::new(),
            })
        }
    }

    /// Feeds 16 kHz mono samples (any length). Returns the highest smoothed probability that
    /// crossed the cutoff, if this audio completed a detection.
    pub fn push(&mut self, samples: &[i16]) -> Option<f32> {
        self.pending.extend_from_slice(samples);
        let mut hit = None;
        let mut offset = 0;
        while self.pending.len() - offset >= CHUNK {
            let chunk: [i16; CHUNK] = self.pending[offset..offset + CHUNK].try_into().unwrap();
            offset += CHUNK;
            if let Some(p) = self.push_chunk(&chunk) {
                hit = Some(hit.map_or(p, |h: f32| h.max(p)));
            }
        }
        self.pending.drain(..offset);
        hit
    }

    fn push_chunk(&mut self, chunk: &[i16; CHUNK]) -> Option<f32> {
        let mut feats = [0u16; FEATURES];
        let mut read = 0usize;
        let n = unsafe { mww_frontend_process(self.frontend, chunk.as_ptr(), CHUNK, feats.as_mut_ptr(), &mut read) };
        if n as usize != FEATURES {
            return None;
        }
        for v in feats {
            let f = v as f32 * 0.0390625;
            let q = (f / self.in_q.scale + self.in_q.zero_point as f32).round().clamp(-128.0, 127.0);
            self.frames.push(q as i8);
        }
        if self.frames.len() < self.stride * FEATURES {
            return None;
        }
        let p = unsafe {
            let dst = (self.tf.tensor_data)(self.input) as *mut i8;
            std::ptr::copy_nonoverlapping(self.frames.as_ptr(), dst, self.frames.len());
            if (self.tf.invoke)(self.interp) != 0 {
                self.frames.clear();
                return None;
            }
            let out = *((self.tf.tensor_data)(self.output) as *const u8);
            #[cfg(test)]
            self.trace.push(out);
            (out as f32 - self.out_q.zero_point as f32) * self.out_q.scale
        };
        self.frames.clear();
        self.probs.push_back(p);
        if self.probs.len() > self.window {
            self.probs.pop_front();
        }
        if self.refractory > 0 {
            self.refractory -= 1;
            return None;
        }
        if self.probs.len() < self.window {
            return None;
        }
        let mean = self.probs.iter().sum::<f32>() / self.window as f32;
        if mean > self.cutoff {
            self.refractory = REFRACTORY_INVOKES;
            self.probs.clear();
            return Some(mean);
        }
        None
    }
}

impl Drop for MwwModel {
    fn drop(&mut self) {
        unsafe {
            mww_frontend_free(self.frontend);
            (self.tf.interpreter_delete)(self.interp);
            (self.tf.options_delete)(self.opts);
            (self.tf.model_delete)(self.model);
        }
    }
}

/// Every model found in `model_dir` (one `<id>.json` manifest per phrase).
pub struct MwwDetector {
    pub models: Vec<MwwModel>,
}

impl MwwDetector {
    /// Loads the library and every manifest in the directory. Err when nothing could be loaded
    /// (the caller then keeps sherpa only).
    pub fn load(lib: &Path, model_dir: &Path) -> Result<Self, String> {
        let tf = std::sync::Arc::new(TfLite::open(lib)?);
        let mut manifests: Vec<PathBuf> = std::fs::read_dir(model_dir)
            .map_err(|e| format!("{}: {e}", model_dir.display()))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .collect();
        manifests.sort();
        let mut models = Vec::new();
        let mut errors = Vec::new();
        for m in manifests {
            match MwwModel::load(tf.clone(), &m) {
                Ok(model) => models.push(model),
                Err(e) => errors.push(e),
            }
        }
        if models.is_empty() {
            return Err(if errors.is_empty() { format!("no models in {}", model_dir.display()) } else { errors.join("; ") });
        }
        Ok(MwwDetector { models })
    }

    /// Feeds audio to every model; returns the first (keyword id, probability) detected.
    pub fn push(&mut self, samples: &[i16]) -> Option<(String, f32)> {
        let mut found = None;
        for m in &mut self.models {
            if let Some(p) = m.push(samples) {
                if found.is_none() {
                    found = Some((m.keyword_id.clone(), p));
                }
            }
        }
        found
    }

    pub fn covered_ids(&self) -> Vec<String> {
        self.models.iter().flat_map(|m| m.covers.iter().cloned()).collect()
    }

    pub fn keyword_ids(&self) -> Vec<String> {
        self.models.iter().map(|m| m.keyword_id.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
    }

    fn wav(name: &str) -> Vec<i16> {
        let b = std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)).unwrap();
        let data = b.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
        b[data..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect()
    }

    /// The library under test: APPMAGE_WAKEWORD_TFLITE, else the copy `just tflite-c` leaves at
    /// .runtime/tflite-c/libtensorflowlite_c.so (built from source; nothing prebuilt is tracked).
    fn tflite_lib() -> PathBuf {
        std::env::var_os("APPMAGE_WAKEWORD_TFLITE")
            .map(PathBuf::from)
            .unwrap_or_else(|| repo().join(".runtime/tflite-c/libtensorflowlite_c.so"))
    }

    /// The "Hey AppMage" model and its test clips are not yet in the public source,
    /// so a public checkout skips the tests that need them.
    fn have(model: bool, fixtures: bool) -> bool {
        let m = repo().join("mkosi.extra/usr/share/appmage/models/wakeword-mww/hey_appmage.tflite");
        let f = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let ok = (!model || m.exists())
            && (!fixtures || ["hey_appmage.wav", "not_wake.wav", "mww_reference_outputs.json"].iter().all(|n| f.join(n).exists()));
        if !ok {
            eprintln!("skipped: the wake-word model or its test clips are not in this checkout");
        }
        ok
    }

    fn detector() -> MwwDetector {
        let lib = tflite_lib();
        assert!(lib.exists(), "{} is missing: run `just tflite-c` first", lib.display());
        MwwDetector::load(&lib, &repo().join("mkosi.extra/usr/share/appmage/models/wakeword-mww"))
            .expect("shipped microWakeWord model loads")
    }

    /// Deterministic stress audio for the bit-exact check: both clips, a gain sweep of the wake
    /// clip, a chirp and pseudo-random noise, so many invokes see non-trivial activations.
    /// Detections expected: the clip at every gain plus its last repeat (6).
    fn stress_audio() -> Vec<i16> {
        let wake = wav("hey_appmage.wav");
        let miss = wav("not_wake.wav");
        let mut pcm = Vec::new();
        pcm.extend_from_slice(&wake);
        pcm.extend_from_slice(&miss);
        for gain in [0.25f32, 0.5, 2.0, 4.0] {
            pcm.extend(wake.iter().map(|&s| (s as f32 * gain).clamp(-32768.0, 32767.0) as i16));
            pcm.extend(std::iter::repeat_n(0i16, 8000));
        }
        let mut seed: u32 = 0x1234_5678;
        for i in 0..32000u32 {
            let t = i as f32 / 16000.0;
            let chirp = (2.0 * std::f32::consts::PI * (200.0 + 1500.0 * t) * t).sin() * 6000.0;
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = ((seed >> 16) as i16 as f32) * 0.05;
            pcm.push((chirp + noise) as i16);
        }
        pcm.extend_from_slice(&wake);
        pcm
    }

    /// The library returns the same quantized output, invoke by invoke, as the reference
    /// recorded from the source-built library (mkosi.custom-packages/tflite-c).
    /// TensorFlow 2.17.1 and 2.22.0, gcc or clang, XNNPACK on or off all produce exactly these
    /// values; the unlicensed prebuilt it replaced differed in 22 of the 874 outputs (same
    /// detections). Regenerate with APPMAGE_MWW_WRITE_REFERENCE=1 only when the model changes.
    #[test]
    fn outputs_are_bit_exact_with_the_reference() {
        if !have(true, true) {
            return;
        }
        let mut d = detector();
        let ids = detections(&mut d, &stress_audio());
        let trace = d.models[0].trace.clone();
        let reference = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mww_reference_outputs.json");
        if std::env::var_os("APPMAGE_MWW_WRITE_REFERENCE").is_some() {
            let doc = serde_json::json!({ "detections": ids, "outputs": trace });
            std::fs::write(&reference, serde_json::to_string(&doc).unwrap() + "\n").unwrap();
            return;
        }
        let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&reference).unwrap()).unwrap();
        let want: Vec<u8> = serde_json::from_value(doc["outputs"].clone()).unwrap();
        let want_ids: Vec<String> = serde_json::from_value(doc["detections"].clone()).unwrap();
        assert_eq!(trace.len(), want.len(), "invoke count");
        let diff = trace.iter().zip(&want).filter(|(a, b)| a != b).count();
        assert_eq!(diff, 0, "{diff} of {} outputs differ from the reference", want.len());
        assert_eq!(ids, want_ids);
    }

    /// Feeds the clip in the daemon's 30 ms frames, then a second of silence.
    fn detections(d: &mut MwwDetector, pcm: &[i16]) -> Vec<String> {
        let mut out = vec![];
        for chunk in pcm.chunks(480).chain(std::iter::repeat_n(&[0i16; 480][..], 34)) {
            if let Some((id, _)) = d.push(chunk) {
                out.push(id);
            }
        }
        out
    }

    #[test]
    fn hey_appmage_is_detected_once() {
        if !have(true, true) {
            return;
        }
        let mut d = detector();
        assert_eq!(detections(&mut d, &wav("hey_appmage.wav")), vec!["hey_appmage".to_string()]);
    }

    #[test]
    fn a_near_miss_is_not() {
        if !have(true, true) {
            return;
        }
        let mut d = detector();
        assert!(detections(&mut d, &wav("not_wake.wav")).is_empty(), "'hey app' must not wake");
    }

    #[test]
    fn covered_aliases_leave_sherpa() {
        if !have(true, false) {
            return;
        }
        let d = detector();
        let covered = d.covered_ids();
        for id in ["hey_appmage", "hey_app_mage", "appmage", "app_mage"] {
            assert!(covered.contains(&id.to_string()), "{id} should be covered");
        }
        assert!(!covered.contains(&"hey_assistant".to_string()));
    }
}
