//! Benchmark: `cargo run --release --example bench -- <dir> [files]`.
//! Generates a tree of `files` names under <dir> (once), then measures the first read, memory,
//! search latency and the time from a file's creation to it being found.

use appmage_file_index::config::Config;
use appmage_file_index::index::Index;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

const WORDS: &[&str] = &["report", "invoice", "holiday", "beach", "tax", "draft", "final", "notes", "photo", "scan", "budget", "letter",
    "project", "meeting", "summary", "contract", "receipt", "plan", "design", "video", "music", "backup", "resume", "slides"];
const EXTS: &[&str] = &["pdf", "txt", "jpg", "png", "docx", "xlsx", "mp4", "md", "odt", "flac"];

fn rss_kb() -> u64 {
    let s = fs::read_to_string("/proc/self/statm").unwrap();
    s.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap() * 4
}

fn pct(v: &mut [Duration], p: f64) -> f64 {
    v.sort();
    v[((v.len() as f64 - 1.0) * p).round() as usize].as_secs_f64() * 1e3
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let root = PathBuf::from(args.get(1).expect("usage: bench <dir> [files]"));
    let files: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(300_000);
    if !root.join(".generated").exists() {
        let t = Instant::now();
        let mut seed: u64 = 42;
        let mut rnd = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let per_dir = 100;
        let dirs = files.div_ceil(per_dir);
        for d in 0..dirs {
            let dir = root.join(format!("{}-{}", WORDS[d % WORDS.len()], d / 30)).join(format!("{}-{d}", WORDS[(d / 7) % WORDS.len()]));
            fs::create_dir_all(&dir).unwrap();
            for f in 0..per_dir.min(files - d * per_dir) {
                let r = rnd() as usize;
                let name = format!("{} {} {}.{}", WORDS[r % WORDS.len()], WORDS[(r >> 8) % WORDS.len()], r % 100_000, EXTS[(r >> 16) % EXTS.len()]);
                fs::write(dir.join(if f % 2 == 0 { name.replace(' ', "-") } else { name }), b"").unwrap();
            }
        }
        fs::write(root.join(".generated"), b"").unwrap();
        eprintln!("generated {files} files in {dirs} folders in {:?}", t.elapsed());
    }
    let before = rss_kb();
    let mut cfg = Config { roots: vec![root.clone()], ..Config::default() };
    cfg.normalize();
    let t = Instant::now();
    let mut idx = Index::new(cfg);
    idx.settle();
    let build = t.elapsed();
    let after = rss_kb();
    println!("build: {} names, {} folders, {} watches in {:.0} ms", idx.live, idx.dir_count(), idx.watches, build.as_secs_f64() * 1e3);
    println!("memory: rss +{} KiB (tables {} KiB)", after - before, idx.table_bytes() / 1024);
    for q in ["report", "tax final", "holiday beach 123", "invoice.pdf", "zzzznotthere", "*budget*.xlsx", "re", "e"] {
        let mut times = Vec::new();
        let mut count = 0;
        for _ in 0..300 {
            let t = Instant::now();
            let r = idx.search(q, 20, None, None);
            times.push(t.elapsed());
            count = r.count;
        }
        println!("search {q:?}: {count} matches, p50 {:.3} ms, p99 {:.3} ms", pct(&mut times, 0.5), pct(&mut times, 0.99));
    }
    let mut lat = Vec::new();
    for i in 0..200 {
        let p = root.join(format!("{}-0/fresh-file-{i}.txt", WORDS[0]));
        let t = Instant::now();
        fs::write(&p, b"").unwrap();
        idx.settle();
        let found = idx.search(&format!("fresh-file-{i}.txt"), 1, None, None).hits.len();
        lat.push(t.elapsed());
        assert_eq!(found, 1);
        fs::remove_file(&p).unwrap();
    }
    println!("create -> searchable: p50 {:.3} ms, p99 {:.3} ms", pct(&mut lat, 0.5), pct(&mut lat, 0.99));
}
