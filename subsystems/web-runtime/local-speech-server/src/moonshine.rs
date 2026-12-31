//! Small binding to the Moonshine v3 C ABI. The shared object comes from the
//! read-only OS, never a downloaded model directory. All native calls are
//! serialized on the recognition worker. Borrowed lines are copied immediately.
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr;

#[repr(C)]
struct OptionPair {
    name: *const c_char,
    value: *const c_char,
}
#[repr(C)]
struct Transcript {
    lines: *const Line,
    count: u64,
}
#[repr(C)]
struct Line {
    text: *const c_char,
    audio: *const f32,
    samples: usize,
    start: f32,
    duration: f32,
    id: u64,
    complete: i8,
    updated: i8,
    new: i8,
    changed: i8,
    speaker_changed: i8,
    spans: *const c_void,
    span_count: u64,
    latency: u32,
    words: *const c_void,
    word_count: u64,
}

type Control = unsafe extern "C" fn(i32, i32) -> i32;
pub struct Model {
    handle: i32,
    create: unsafe extern "C" fn(i32, u32) -> i32,
    terms: unsafe extern "C" fn(i32, *const c_char) -> i32,
    start: Control,
    stop: Control,
    release: Control,
    add: unsafe extern "C" fn(i32, i32, *const f32, u64, i32, u32) -> i32,
    update: unsafe extern "C" fn(i32, i32, u32, *mut *const Transcript) -> i32,
    free: unsafe extern "C" fn(i32),
}

pub struct Stream<'a> {
    model: &'a Model,
    id: i32,
}
fn check(code: i32) -> Result<(), ()> {
    if code == 0 { Ok(()) } else { Err(()) }
}
impl Model {
    pub fn load(dir: &str, arch: &str) -> Result<Self, ()> {
        let arch = match arch {
            "small" => 4,
            "medium" => 5,
            _ => return Err(()),
        };
        let dir = CString::new(dir).map_err(|_| ())?;
        // SAFETY: signatures and layouts below follow moonshine-c-api.h v30000.
        // The single process-wide library stays loaded until process exit.
        unsafe {
            let lib = libc::dlopen(
                c"/usr/lib/appmage/local-speech-server/libmoonshine.so".as_ptr(),
                libc::RTLD_NOW | libc::RTLD_LOCAL,
            );
            if lib.is_null() {
                return Err(());
            }
            macro_rules! sym {
                ($name:literal,$ty:ty) => {{
                    let p = libc::dlsym(lib, concat!("moonshine_", $name, "\0").as_ptr().cast());
                    if p.is_null() {
                        return Err(());
                    }
                    std::mem::transmute::<*mut c_void, $ty>(p)
                }};
            }
            let version = sym!("get_version", unsafe extern "C" fn() -> i32);
            if version() / 10000 != 3 {
                return Err(());
            }
            let load = sym!(
                "load_transcriber_from_files",
                unsafe extern "C" fn(*const c_char, u32, *const OptionPair, u64, i32) -> i32
            );
            let mut model = Self {
                handle: -1,
                create: sym!("create_stream", unsafe extern "C" fn(i32, u32) -> i32),
                terms: sym!(
                    "transcriber_set_keyterms",
                    unsafe extern "C" fn(i32, *const c_char) -> i32
                ),
                start: sym!("start_stream", Control),
                stop: sym!("stop_stream", Control),
                release: sym!("free_stream", Control),
                add: sym!(
                    "transcribe_add_audio_to_stream",
                    unsafe extern "C" fn(i32, i32, *const f32, u64, i32, u32) -> i32
                ),
                update: sym!(
                    "transcribe_stream",
                    unsafe extern "C" fn(i32, i32, u32, *mut *const Transcript) -> i32
                ),
                free: sym!("free_transcriber", unsafe extern "C" fn(i32)),
            };
            // Preserve the native 8192-sample lookbehind. The caller also
            // supplies 300 ms of real microphone history before wake.
            let opts = [
                (c"word_timestamps", c"false"),
                (c"identify_speakers", c"false"),
                // Short continuations can fall below the default half-second
                // average even when the microphone captured every word.
                (c"vad_threshold", c"0.32"),
            ]
            .map(|(k, v)| OptionPair {
                name: k.as_ptr(),
                value: v.as_ptr(),
            });
            model.handle = load(dir.as_ptr(), arch, opts.as_ptr(), opts.len() as u64, 30000);
            if model.handle < 0 {
                return Err(());
            }
            Ok(model)
        }
    }
    pub fn stream(&self, terms: &CStr) -> Result<Stream<'_>, ()> {
        // SAFETY: the transcriber outlives Stream. Clear the previous session's
        // keyterms even when no terms were supplied.
        unsafe {
            check((self.terms)(self.handle, terms.as_ptr()))?;
            let id = (self.create)(self.handle, 0);
            if id < 0 {
                return Err(());
            }
            let stream = Stream { model: self, id };
            check((self.start)(self.handle, id))?;
            Ok(stream)
        }
    }
}
impl Stream<'_> {
    pub fn push(&self, audio: &[f32]) -> Result<(), ()> {
        // SAFETY: audio is valid for the call, and length is in samples.
        unsafe {
            check((self.model.add)(
                self.model.handle,
                self.id,
                audio.as_ptr(),
                audio.len() as u64,
                16000,
                0,
            ))
        }
    }
    pub fn read(&self, finish: bool) -> Result<Vec<(u64, String, bool)>, ()> {
        let mut result = Vec::new();
        let handle = self.model.handle;
        // SAFETY: Moonshine owns the result until the next native call. Never
        // keep a pointer or borrowed text across that boundary.
        unsafe {
            if finish {
                check((self.model.stop)(handle, self.id))?;
            }
            let mut raw = ptr::null();
            // MOONSHINE_FLAG_FORCE_UPDATE bypasses the normal half-second cache.
            // Only a stop or the native detector can mark a line complete.
            check((self.model.update)(handle, self.id, 1, &mut raw))?;
            let t = raw.as_ref().ok_or(())?;
            if t.count == 0 {
                return Ok(result);
            }
            if t.lines.is_null() || t.count > 100000 {
                return Err(());
            }
            for l in std::slice::from_raw_parts(t.lines, t.count as usize) {
                if l.text.is_null() || (l.updated == 0 && l.new == 0 && !finish) {
                    continue;
                }
                let text = CStr::from_ptr(l.text).to_string_lossy().into_owned();
                result.push((l.id, text, l.complete != 0));
            }
        }
        Ok(result)
    }
}
impl Drop for Stream<'_> {
    fn drop(&mut self) {
        // SAFETY: unique stream ID, still-live model.
        unsafe {
            (self.model.release)(self.model.handle, self.id);
        }
    }
}
impl Drop for Model {
    fn drop(&mut self) {
        // SAFETY: no borrowed streams can remain when the model is dropped.
        if self.handle >= 0 {
            unsafe { (self.free)(self.handle) }
        }
    }
}
