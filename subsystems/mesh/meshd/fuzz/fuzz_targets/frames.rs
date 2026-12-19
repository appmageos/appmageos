//! cargo-fuzz target (spec §11.8): agent-channel frames meshd accepts.
#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = appmage_meshd::control::decode_frame(data);
});
