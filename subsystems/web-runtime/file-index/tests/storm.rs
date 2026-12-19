//! The index must equal a fresh walk of the disk after any storm of changes.

use appmage_file_index::config::Config;
use appmage_file_index::index::Index;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

static N: AtomicU32 = AtomicU32::new(0);

struct Tmp(PathBuf);
impl Tmp {
    fn new() -> Tmp {
        let p = std::env::temp_dir().join(format!("fi-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        Tmp(p)
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

fn config(root: &Path) -> Config {
    let mut c = Config { roots: vec![root.to_path_buf()], ..Config::default() };
    c.normalize();
    c
}

/// An independent walk with the same rules: what the index must hold.
fn reference(cfg: &Config) -> Vec<(Vec<u8>, bool)> {
    fn skip(cfg: &Config, name: &[u8], path: &Path) -> bool {
        (!cfg.show_hidden && name.first() == Some(&b'.'))
            || cfg.skip_names.iter().any(|s| s.as_bytes() == name)
            || cfg.exclude_suffixes.iter().any(|s| String::from_utf8_lossy(name).to_lowercase().ends_with(s.as_str()))
            || cfg.exclude_paths.iter().any(|p| p == path)
    }
    fn marked(cfg: &Config, dir: &Path) -> bool {
        cfg.markers.iter().any(|m| fs::symlink_metadata(dir.join(m)).is_ok())
    }
    fn walk(cfg: &Config, dir: &Path, out: &mut Vec<(Vec<u8>, bool)>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for item in rd.flatten() {
            let name = item.file_name();
            let path = dir.join(&name);
            if skip(cfg, name.as_bytes(), &path) {
                continue;
            }
            let folder = item.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if folder && marked(cfg, &path) {
                continue;
            }
            out.push((path.as_os_str().as_bytes().to_vec(), folder));
            if folder {
                walk(cfg, &path, out);
            }
        }
    }
    let mut out = Vec::new();
    for r in &cfg.roots {
        if !marked(cfg, r) {
            walk(cfg, r, &mut out);
        }
    }
    out.sort();
    out
}

fn built(cfg: Config) -> Index {
    let mut idx = Index::new(cfg);
    idx.settle();
    assert!(!idx.building);
    idx
}

#[track_caller]
fn assert_exact(idx: &mut Index, what: &str) {
    idx.settle();
    let got = idx.snapshot();
    let want = reference(&idx.cfg);
    if got != want {
        let g: std::collections::BTreeSet<_> = got.iter().cloned().collect();
        let w: std::collections::BTreeSet<_> = want.iter().cloned().collect();
        let extra: Vec<_> = g.difference(&w).take(10).map(|(p, f)| (String::from_utf8_lossy(p).into_owned(), *f)).collect();
        let missing: Vec<_> = w.difference(&g).take(10).map(|(p, f)| (String::from_utf8_lossy(p).into_owned(), *f)).collect();
        panic!("{what}: index differs from a fresh walk\n  extra: {extra:?}\n  missing: {missing:?}");
    }
    // And a brand-new index agrees too.
    assert_eq!(built(idx.cfg.clone()).snapshot(), got, "{what}: a fresh index differs");
    assert_eq!(idx.live, got.len(), "{what}: live count");
}

fn touch(p: &Path) {
    fs::write(p, b"x").unwrap();
}

fn sample_tree(root: &Path) {
    for d in ["Documents/Taxes/2025", "Documents/Letters", "Pictures/Holiday", "Projects/app/src", "Projects/app/node_modules/left-pad",
              "Projects/app/target/release", "Projects/py/.venv/lib", "Projects/py/env/lib", "Videos/Studio/Launch.amstudio/renders",
              ".ssh", ".config/appmage", "Secret/inner", "Music/.git/objects"] {
        fs::create_dir_all(root.join(d)).unwrap();
    }
    for f in ["Documents/Taxes/2025/tax-report.pdf", "Documents/Taxes/2025/Tax Report Final.PDF", "Documents/Letters/letter.txt",
              "Pictures/Holiday/beach.jpg", "Pictures/Holiday/.thumb.jpg", "Projects/app/src/main.rs", "Projects/app/node_modules/left-pad/index.js",
              "Projects/app/target/CACHEDIR.TAG", "Projects/app/target/release/app", "Projects/py/env/pyvenv.cfg", "Projects/py/env/lib/x.py",
              "Videos/Studio/Launch.amstudio/renders/out.mp4", "Videos/clip.mp4", ".ssh/id_ed25519", ".bashrc", "Secret/.noindex", "Secret/inner/plan.txt",
              "Music/song.flac", "tax.txt"] {
        touch(&root.join(f));
    }
}

#[test]
fn first_read_follows_every_rule() {
    let t = Tmp::new();
    sample_tree(&t.0);
    let mut cfg = config(&t.0);
    cfg.exclude_suffixes = vec![".amstudio".into()];
    cfg.exclude_paths = vec![t.0.join("Music/song.flac")];
    cfg.normalize();
    let mut idx = built(cfg);
    let names: Vec<String> = idx.snapshot().iter().map(|(p, _)| String::from_utf8_lossy(&p[t.0.as_os_str().len() + 1..]).into_owned()).collect();
    for hidden in ["node_modules", "target", ".venv", "env", ".ssh", ".bashrc", ".thumb.jpg", "Secret", "plan.txt", "Launch.amstudio", "out.mp4", ".git", "song.flac"] {
        assert!(!names.iter().any(|n| n.rsplit('/').next() == Some(hidden)), "{hidden} should not be indexed: {names:?}");
    }
    for shown in ["Documents/Taxes/2025/tax-report.pdf", "Videos/clip.mp4", "Projects/app/src/main.rs", "Music", "tax.txt", "Videos/Studio"] {
        assert!(names.iter().any(|n| n == shown), "{shown} should be indexed: {names:?}");
    }
    assert_exact(&mut idx, "first read");
}

#[test]
fn storms_of_changes_keep_the_index_exact() {
    let t = Tmp::new();
    sample_tree(&t.0);
    let mut idx = built(config(&t.0));
    let mut rng = Rng(0x9E3779B97F4A7C15);
    let mut dirs: Vec<PathBuf> = vec![t.0.clone()];
    let mut files: Vec<PathBuf> = Vec::new();
    for round in 0..40 {
        for op in 0..150 {
            dirs.retain(|d| d.is_dir());
            files.retain(|f| f.exists());
            let d = dirs[rng.below(dirs.len())].clone();
            match rng.below(12) {
                0 | 1 | 2 => {
                    let f = d.join(format!("file-{round}-{op}.txt"));
                    touch(&f);
                    files.push(f);
                }
                3 => {
                    // A folder with contents written immediately (listing races the writes).
                    let nd = d.join(format!("dir-{round}-{op}"));
                    fs::create_dir_all(nd.join("sub/deeper")).unwrap();
                    for k in 0..5 {
                        touch(&nd.join(format!("a{k}")));
                        touch(&nd.join("sub/deeper").join(format!("b{k}")));
                    }
                    dirs.push(nd.clone());
                    dirs.push(nd.join("sub"));
                }
                4 if !files.is_empty() => {
                    let f = files.swap_remove(rng.below(files.len()));
                    let to = dirs[rng.below(dirs.len())].join(format!("renamed-{round}-{op}"));
                    if fs::rename(&f, &to).is_ok() {
                        files.push(to);
                    }
                }
                5 if dirs.len() > 1 => {
                    // Move a folder somewhere else (never into itself).
                    let from = dirs[1 + rng.below(dirs.len() - 1)].clone();
                    let target = dirs[rng.below(dirs.len())].clone();
                    if !target.starts_with(&from) {
                        let _ = fs::rename(&from, target.join(format!("moved-{round}-{op}")));
                    }
                }
                6 if !files.is_empty() => {
                    let f = files.swap_remove(rng.below(files.len()));
                    let _ = fs::remove_file(f);
                }
                7 if dirs.len() > 1 && rng.below(3) == 0 => {
                    let gone = dirs[1 + rng.below(dirs.len() - 1)].clone();
                    let _ = fs::remove_dir_all(gone);
                }
                8 => {
                    let m = d.join(".noindex");
                    if m.exists() { let _ = fs::remove_file(m); } else { touch(&m); }
                }
                9 => {
                    let m = d.join("CACHEDIR.TAG");
                    if m.exists() { let _ = fs::remove_file(m); } else if rng.below(4) == 0 { touch(&m); }
                }
                10 => {
                    // Hidden <-> visible renames, and a folder moved out of the index and back.
                    let h = d.join(format!(".hidden-{round}-{op}"));
                    fs::create_dir_all(h.join("x")).unwrap();
                    touch(&h.join("x/y"));
                    if rng.below(2) == 0 {
                        let _ = fs::rename(&h, d.join(format!("shown-{round}-{op}")));
                    }
                }
                _ => {
                    let f = d.join(format!("gone-{round}-{op}"));
                    touch(&f);
                    let _ = fs::remove_file(&f); // created and deleted before the index looks
                }
            }
            if op % 37 == 0 {
                idx.process_events(); // sometimes catch up halfway, like a live helper
            }
        }
        assert_exact(&mut idx, &format!("round {round}"));
    }
    assert!(idx.watches > 0);
}

#[test]
fn moving_a_folder_out_of_the_index_and_back() {
    let t = Tmp::new();
    let root = t.0.join("home");
    let outside = t.0.join("outside");
    fs::create_dir_all(root.join("a/b/c")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    touch(&root.join("a/b/c/deep.txt"));
    let mut idx = built(config(&root));
    fs::rename(root.join("a"), outside.join("a")).unwrap();
    assert_exact(&mut idx, "moved out");
    touch(&outside.join("a/b/c/while-away.txt"));
    fs::rename(outside.join("a"), root.join("back")).unwrap();
    touch(&root.join("back/b/c/after.txt"));
    assert_exact(&mut idx, "moved back");
    assert!(idx.search("while-away", 5, None, None).hits.len() == 1);
}

#[test]
fn a_folder_filling_while_it_is_listed_is_complete() {
    let t = Tmp::new();
    let mut idx = built(config(&t.0));
    let dir = t.0.join("burst");
    let writer = {
        let dir = dir.clone();
        std::thread::spawn(move || {
            fs::create_dir(&dir).unwrap();
            for i in 0..3000 {
                if i % 500 == 0 {
                    fs::create_dir_all(dir.join(format!("sub{i}"))).unwrap();
                }
                touch(&dir.join(format!("sub{}", i / 500 * 500)).join(format!("f{i}")));
            }
        })
    };
    while !writer.is_finished() {
        idx.process_events();
        idx.work(Duration::from_micros(200));
    }
    writer.join().unwrap();
    assert_exact(&mut idx, "burst");
    assert_eq!(idx.search("f", 10_000, Some(dir.as_os_str().as_bytes()), Some(false)).count, 3000);
}

#[test]
fn noindex_hides_and_reveals_live() {
    let t = Tmp::new();
    fs::create_dir_all(t.0.join("Work/private/more")).unwrap();
    touch(&t.0.join("Work/private/more/salary.xlsx"));
    let mut idx = built(config(&t.0));
    assert_eq!(idx.search("salary", 5, None, None).hits.len(), 1);
    touch(&t.0.join("Work/private/.noindex"));
    idx.settle();
    assert_eq!(idx.search("salary", 5, None, None).hits.len(), 0);
    assert_eq!(idx.search("private", 5, None, None).hits.len(), 0);
    touch(&t.0.join("Work/private/added-while-hidden.txt"));
    assert_exact(&mut idx, "hidden");
    fs::remove_file(t.0.join("Work/private/.noindex")).unwrap();
    idx.settle();
    assert_eq!(idx.search("added-while-hidden", 5, None, None).hits.len(), 1);
    assert_exact(&mut idx, "revealed");
}

#[test]
fn an_overflow_recovers_to_an_exact_match() {
    let t = Tmp::new();
    sample_tree(&t.0);
    let mut idx = built(config(&t.0));
    for i in 0..200 {
        fs::create_dir_all(t.0.join(format!("lost/{i}"))).unwrap();
        touch(&t.0.join(format!("lost/{i}/file{i}")));
    }
    fs::remove_dir_all(t.0.join("Documents")).unwrap();
    idx.simulate_overflow(); // every queued event is dropped, as the kernel does
    assert!(idx.building);
    assert_exact(&mut idx, "after overflow");
    assert_eq!(idx.overflows, 1);
    assert_eq!(idx.search("file199", 5, None, None).hits.len(), 1);
    assert_eq!(idx.search("tax-report", 5, None, None).hits.len(), 0);
}

#[test]
fn tombstones_compact_without_losing_anything() {
    let t = Tmp::new();
    fs::create_dir_all(t.0.join("keep")).unwrap();
    for i in 0..500 {
        touch(&t.0.join(format!("keep/k{i}")));
    }
    let mut idx = built(config(&t.0));
    for round in 0..4 {
        fs::create_dir_all(t.0.join("churn")).unwrap();
        for i in 0..3000 {
            touch(&t.0.join(format!("churn/c{round}-{i}")));
        }
        idx.settle();
        fs::remove_dir_all(t.0.join("churn")).unwrap();
        idx.settle();
    }
    assert!(idx.compactions > 0, "churn should have compacted");
    assert_exact(&mut idx, "compacted");
    assert_eq!(idx.search("k49", 20, None, None).hits.len(), 11); // k49, k490..k499
    touch(&t.0.join("keep/new-after-compaction"));
    assert_exact(&mut idx, "after compaction");
}

#[test]
fn search_ranks_and_filters() {
    let t = Tmp::new();
    sample_tree(&t.0);
    fs::create_dir_all(t.0.join("report")).unwrap();
    touch(&t.0.join("Documents/my-report-2024.txt"));
    let bad = t.0.join(std::ffi::OsStr::from_bytes(b"caf\xe9-report.txt"));
    touch(&bad);
    let idx = built(config(&t.0));
    let r = idx.search("tax", 10, None, None);
    let names: Vec<String> = r.hits.iter().map(|h| String::from_utf8_lossy(&h.path).rsplit('/').next().unwrap().to_string()).collect();
    assert_eq!(names[0], "tax.txt", "exact stem first: {names:?}");
    assert!(names.contains(&"Taxes".to_string()) && names.contains(&"Tax Report Final.PDF".to_string()), "case-insensitive: {names:?}");
    // Every word must match, in any order.
    let r = idx.search("final tax", 10, None, None);
    assert_eq!(r.hits.len(), 1);
    // Folders only, files only.
    assert!(idx.search("report", 10, None, Some(true)).hits.iter().all(|h| h.folder));
    assert!(idx.search("report", 10, None, Some(false)).hits.iter().all(|h| !h.folder));
    // Wildcards.
    let r = idx.search("*report*.pdf", 10, None, None);
    assert_eq!(r.hits.len(), 2, "{:?}", r.hits);
    // Under a folder; an uncovered folder says so.
    let docs = t.0.join("Documents");
    let r = idx.search("report", 10, Some(docs.as_os_str().as_bytes()), None);
    assert_eq!(r.count, 3);
    assert!(r.covered);
    assert!(!idx.search("x", 10, Some(t.0.join(".ssh").as_os_str().as_bytes()), None).covered);
    assert!(!idx.search("x", 10, Some(b"/nonexistent/elsewhere"), None).covered);
    // Non-UTF-8 names come back byte-exact.
    let r = idx.search("caf", 10, None, None);
    assert_eq!(r.hits[0].path, bad.as_os_str().as_bytes());
    // The limit bounds the answer, not the count.
    let r = idx.search("e", 2, None, None);
    assert_eq!(r.hits.len(), 2);
    assert!(r.count > 2);
}

#[test]
fn disabled_frees_everything() {
    let t = Tmp::new();
    sample_tree(&t.0);
    let mut idx = built(config(&t.0));
    assert!(idx.live > 0);
    let mut off = idx.cfg.clone();
    off.enabled = false;
    idx.configure(off);
    assert_eq!(idx.live, 0);
    assert_eq!(idx.watches, 0);
    assert!(idx.inotify_fd().is_none());
    assert_eq!(idx.table_bytes(), 0);
}
