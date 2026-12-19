//! Engine settings every WebKit process of ours needs, in one place (2026-12-17).
//!
//! WebKit reads them from the environment, and its page processes inherit the shell's. `main()`
//! calls `apply()` before anything else, so the desktop, sign-in and lock screens, the Browser,
//! web apps, the installer window and remote sessions all get them, whatever starts the shell.
//!
//! `WEBKIT_SKIA_MSAA_SAMPLE_COUNT=0`: WebKitGTK 2.54.3 draws every CSS filter (blur, drop-shadow)
//! with 8x antialiasing into buffers of nine times the normal size. One click on our website
//! created 7 to 9 GB of them on a laptop with 7 GB of memory, and the page froze for 4 to 15
//! seconds while the kernel moved graphics memory around. Text, shapes and layers are painted
//! without it either way.
//!
//! Our package 2.54.5 carries 0015-webkit-msaa-canvas-only.patch, which keeps the antialiasing
//! for canvas only, where it makes drawing faster. The engine that is loaded now decides, so a
//! shell that reaches a machine with the older engine still sets the switch there.

use std::env;
use std::ffi::OsString;

type Version = (u32, u32, u32);

const NO_MSAA: (&str, &str) = ("WEBKIT_SKIA_MSAA_SAMPLE_COUNT", "0");

/// The first engine package of ours whose filters don't use the antialiasing.
const CANVAS_ONLY_SINCE: Version = (2, 54, 5);

/// The settings still to set: a value already in the environment wins (for measurements).
fn missing(engine: Version, current: impl Fn(&str) -> Option<OsString>) -> Option<(&'static str, &'static str)> {
    (engine < CANVAS_ONLY_SINCE && current(NO_MSAA.0).is_none()).then_some(NO_MSAA)
}

/// The engine library this process has loaded, not the one it was built with.
fn loaded_engine() -> Version {
    (webkit6::functions::major_version(), webkit6::functions::minor_version(), webkit6::functions::micro_version())
}

/// Call first in `main()`, before any other thread exists.
pub fn apply() {
    if let Some((name, value)) = missing(loaded_engine(), |name| env::var_os(name)) {
        // SAFETY: main() has started no other thread yet.
        unsafe { env::set_var(name, value) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_engine_without_the_canvas_only_patch_gets_the_switch() {
        for engine in [(2, 52, 9), (2, 54, 3), (2, 54, 4)] {
            assert_eq!(missing(engine, |_| None), Some(NO_MSAA), "{engine:?}");
        }
        for engine in [(2, 54, 5), (2, 54, 6), (2, 56, 0), (3, 0, 0)] {
            assert_eq!(missing(engine, |_| None), None, "{engine:?}");
        }
    }

    #[test]
    fn a_value_already_set_is_kept() {
        assert_eq!(missing((2, 54, 3), |_| Some("8".into())), None);
    }

    #[test]
    fn the_loaded_engine_is_asked() {
        assert_eq!(loaded_engine().0, 2);
    }
}
