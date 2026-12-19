//! cargo-fuzz target (spec §11.8): the peer-map decoder and verifier on arbitrary bytes.
//! Run: `cargo +nightly fuzz run map_decoder -- -max_total_time=1800` (seed corpus:
//! the envelopes in tests/vectors/maps.json).
#![no_main]
use appmage_meshd::verify::{SeqRule, Verifier};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = appmage_meshd::map::decode_envelope(data);
    // A fixed pinned key: anything that verifies must have been signed by it.
    let trusted = vec!["1UIH2hlJd9z0atv+wrwudbUtWopCGE/t/cAAJPDj6No=".to_owned()];
    if let Ok(v) = Verifier::new("n", "t", &trusted) {
        let _ = v.verify(data, 0, 1_797_156_000_000, SeqRule::Newer);
    }
});
