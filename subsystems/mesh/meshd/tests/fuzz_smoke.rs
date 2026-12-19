//! P1-AC16: the cargo-fuzz targets' bodies (fuzz/fuzz_targets) run here on stable
//! with seeded mutations of the shared vectors, so every `cargo test` exercises them.
//! Findings: a panic, or a mutated map that verifies with different signed bytes.

mod common;

use appmage_meshd::control;
use appmage_meshd::verify::{SeqRule, Verifier};
use common::Rng;

fn mutate(r: &mut Rng, input: &[u8]) -> Vec<u8> {
    let mut b = input.to_vec();
    for _ in 0..1 + r.below(4) {
        if b.is_empty() {
            b.push(r.below(256) as u8);
            continue;
        }
        let at = r.below(b.len() as u64) as usize;
        match r.below(5) {
            0 => b[at] ^= 1 << r.below(8),
            1 => b.insert(at, r.below(256) as u8),
            2 => {
                let end = (at + 1 + r.below(16) as usize).min(b.len());
                b.drain(at..end);
            }
            3 => {
                let end = (at + 1 + r.below(32) as usize).min(b.len());
                let chunk = b[at..end].to_vec();
                b.splice(at..at, chunk);
            }
            _ => b.truncate(at),
        }
    }
    b
}

#[test]
fn map_decoder_and_verifier_survive_mutations() {
    let v: serde_json::Value = serde_json::from_str(include_str!("vectors/maps.json")).unwrap();
    let trusted: Vec<String> = v["trustedKeys"].as_object().unwrap().values().map(|k| k.as_str().unwrap().to_owned()).collect();
    let verifier = Verifier::new(v["node"].as_str().unwrap(), v["tenant"].as_str().unwrap(), &trusted).unwrap();
    let seeds: Vec<&str> = v["cases"].as_array().unwrap().iter().map(|c| c["envelope"].as_str().unwrap()).collect();
    let original = verifier.verify(seeds[0].as_bytes(), 0, common::NOW, SeqRule::Newer).unwrap().map;
    let n: u64 = std::env::var("MESH_FUZZ_ITERATIONS").ok().and_then(|s| s.parse().ok()).unwrap_or(20_000);
    let mut r = Rng::new(7);
    for _ in 0..n {
        let seed = seeds[r.below(seeds.len() as u64) as usize].as_bytes();
        let input = mutate(&mut r, seed);
        if let Ok(ok) = verifier.verify(&input, 0, common::NOW, SeqRule::Newer) {
            // Only semantically identical maps may verify (whitespace, key order, number spelling).
            let same_as_some_seed = ok.map == original || seeds.iter().any(|s| verifier.verify(s.as_bytes(), 0, common::NOW, SeqRule::Newer).is_ok_and(|o| o.map == ok.map));
            assert!(same_as_some_seed, "mutated map verified: {}", String::from_utf8_lossy(&input));
        }
    }
}

#[test]
fn frame_decoder_survives_mutations() {
    let seeds: [&[u8]; 4] = [
        br#"{"type":"mesh-map","envelope":{"v":1,"keyId":"x"},"baseSeq":3}"#,
        br#"{"type":"mesh-revoke","envelope":{"v":1}}"#,
        br#"{"type":"mesh-edge-token","scope":"relay","token":"a.b.c"}"#,
        br#"{"type":"mesh-call-me-maybe","peer":"n-1","endpoints":["192.168.1.42:41641"]}"#,
    ];
    let mut r = Rng::new(11);
    for _ in 0..50_000 {
        let pick = r.below(4) as usize;
        let input = mutate(&mut r, seeds[pick]);
        let _ = control::decode_frame(&input);
    }
}
