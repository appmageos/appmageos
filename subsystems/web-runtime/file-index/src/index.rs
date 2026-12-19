//! The in-memory name index.
//!
//! Layout: a folder table (each folder's absolute path stored once) and an entry table, in the
//! order entries were added. Every entry's lowercase name sits in one contiguous buffer, each
//! followed by '/', which no name can contain; the original-case bytes live in a second buffer
//! (exact, non-UTF-8 safe paths). A search runs memchr::memmem over the lowercase buffer for the
//! longest query word, maps each hit to its entry by binary search on the entry offsets, checks
//! the other words in that one name, and keeps a bounded top-N.
//!
//! Always current: every indexed folder has an inotify watch. A new folder gets its watch before
//! it is listed, so nothing created in between is missed; creations are idempotent, so names seen
//! twice (listing and event) are added once. A removal or move-away drops the subtree and its
//! watches; a move-in lists the new subtree. A queue overflow re-reads everything. Removed
//! entries are tombstones until a compaction rewrites the tables.

use crate::config::Config;
use crate::inotify::{Event, Inotify};
use memchr::memmem;
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const NONE: u32 = u32::MAX;
const ALIVE: u8 = 1;
const FOLDER: u8 = 2;
/// A folder hidden by a marker (.noindex ...): kept for its events, never shown.
const HIDDEN: u8 = 4;

struct Dir {
    path: Box<[u8]>,
    entry: u32,
    dev: u64,
    wd: i32,
    depth: u16,
    alive: bool,
    pruned: bool,
    children: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Entry {
    dir: u32,
    child: u32,
    name_off: u32,
    lower_off: u32,
    name_len: u16,
    lower_len: u16,
    depth: u16,
    flags: u8,
}

impl Entry {
    fn alive(&self) -> bool {
        self.flags & ALIVE != 0
    }
    fn folder(&self) -> bool {
        self.flags & FOLDER != 0
    }
    fn visible(&self) -> bool {
        self.flags & (ALIVE | HIDDEN) == ALIVE
    }
}

enum Slot {
    One(u32),
    Many(Vec<u32>),
}

#[derive(Default)]
struct IdHasher(u64);
impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, _: &[u8]) {
        unreachable!("keys are pre-hashed u64")
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = n;
    }
}
type IdMap<V> = HashMap<u64, V, BuildHasherDefault<IdHasher>>;

fn name_key(dir: u32, name: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325 ^ (dir as u64).wrapping_mul(0x9E3779B97F4A7C15);
    for &b in name {
        h = (h ^ b as u64).wrapping_mul(0x100000001b3);
    }
    h ^ (h >> 29)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn lowercase_into(name: &[u8], out: &mut Vec<u8>) {
    if name.is_ascii() {
        out.extend(name.iter().map(|b| b.to_ascii_lowercase()));
    } else if let Ok(s) = std::str::from_utf8(name) {
        out.extend_from_slice(s.to_lowercase().as_bytes());
    } else {
        out.extend(name.iter().map(|b| b.to_ascii_lowercase()));
    }
}

fn join(dir: &[u8], name: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(dir.len() + 1 + name.len());
    p.extend_from_slice(dir);
    if dir != b"/" {
        p.push(b'/');
    }
    p.extend_from_slice(name);
    p
}

fn as_path(bytes: &[u8]) -> &Path {
    Path::new(std::ffi::OsStr::from_bytes(bytes))
}

/// FUSE (rclone, sshfs, cloud drives) and network file systems: no change events, often slow.
fn is_remote_fs(path: &[u8]) -> bool {
    let Ok(c) = std::ffi::CString::new(path) else { return false };
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
        return false;
    }
    matches!(st.f_type as u64, 0x65735546 /* fuse */ | 0x6969 /* nfs */ | 0x517B /* smb */ | 0xFF534D42 /* cifs */ | 0xFE534D42 /* smb2 */ | 0x01021997 /* 9p */ | 0x0187 /* autofs */)
}

/// `*` any run, `?` one byte; anchored at both ends.
pub fn glob_match(pat: &[u8], text: &[u8]) -> bool {
    let (mut p, mut t) = (0usize, 0usize);
    let (mut star, mut mark) = (usize::MAX, 0usize);
    while t < text.len() {
        if p < pat.len() && (pat[p] == b'?' || pat[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pat.len() && pat[p] == b'*' {
            star = p;
            mark = t;
            p += 1;
        } else if star != usize::MAX {
            p = star + 1;
            mark += 1;
            t = mark;
        } else {
            return false;
        }
    }
    while p < pat.len() && pat[p] == b'*' {
        p += 1;
    }
    p == pat.len()
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub path: Vec<u8>,
    pub folder: bool,
    pub tier: u8,
    pub depth: u16,
}

#[derive(Debug, Default)]
pub struct SearchOutcome {
    pub hits: Vec<Hit>,
    pub count: usize,
    /// false when `under` is not a folder this index covers (outside the roots, excluded,
    /// hidden or missing): the caller must look some other way.
    pub covered: bool,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Rank(u8, u16, u16, u32); // tier (0 best), depth, name length, entry

pub struct Index {
    pub cfg: Config,
    ino: Option<Inotify>,
    dirs: Vec<Dir>,
    entries: Vec<Entry>,
    names: Vec<u8>,
    lower: Vec<u8>,
    map: IdMap<Slot>,
    wd_map: HashMap<i32, u32>,
    roots: Vec<u32>,
    root_paths: HashSet<Box<[u8]>>,
    exclude: HashSet<Box<[u8]>>,
    special_parents: HashSet<Box<[u8]>>,
    skip_names: HashSet<Box<[u8]>>,
    markers: Vec<Box<[u8]>>,
    suffixes: Vec<Vec<u8>>,
    queue: VecDeque<u32>,
    events: Vec<Event>,
    pub building: bool,
    build_started: Option<Instant>,
    pub build_ms: u64,
    pub live: usize,
    live_dirs: usize,
    dead: usize,
    dead_dirs: usize,
    pub watches: usize,
    pub unwatched: usize,
    pub degraded: Option<String>,
    pub last_update_ms: u64,
    pub overflows: u64,
    pub compactions: u64,
    pub missing_roots: Vec<String>,
}

impl Index {
    pub fn new(cfg: Config) -> Index {
        let mut idx = Index {
            cfg: Config::default(),
            ino: None,
            dirs: Vec::new(),
            entries: Vec::new(),
            names: Vec::new(),
            lower: Vec::new(),
            map: IdMap::default(),
            wd_map: HashMap::new(),
            roots: Vec::new(),
            root_paths: HashSet::new(),
            exclude: HashSet::new(),
            special_parents: HashSet::new(),
            skip_names: HashSet::new(),
            markers: Vec::new(),
            suffixes: Vec::new(),
            queue: VecDeque::new(),
            events: Vec::new(),
            building: false,
            build_started: None,
            build_ms: 0,
            live: 0,
            live_dirs: 0,
            dead: 0,
            dead_dirs: 0,
            watches: 0,
            unwatched: 0,
            degraded: None,
            last_update_ms: 0,
            overflows: 0,
            compactions: 0,
            missing_roots: Vec::new(),
        };
        idx.configure(cfg);
        idx
    }

    pub fn inotify_fd(&self) -> Option<i32> {
        self.ino.as_ref().map(|i| i.fd())
    }

    pub fn dir_count(&self) -> usize {
        self.live_dirs
    }

    /// Applies a configuration: disabled frees everything; enabled (re)builds from scratch.
    pub fn configure(&mut self, cfg: Config) {
        self.cfg = cfg;
        let bytes = |p: &Path| -> Box<[u8]> { p.as_os_str().as_bytes().into() };
        self.root_paths = self.cfg.roots.iter().map(|p| bytes(p)).collect();
        self.exclude = self.cfg.exclude_paths.iter().map(|p| bytes(p)).collect();
        self.special_parents = self.cfg.exclude_paths.iter().chain(self.cfg.roots.iter()).filter_map(|p| p.parent().map(bytes)).collect();
        self.skip_names = self.cfg.skip_names.iter().map(|s| s.as_bytes().into()).collect();
        self.markers = self.cfg.markers.iter().map(|s| s.as_bytes().into()).collect();
        self.suffixes = self.cfg.exclude_suffixes.iter().map(|s| s.as_bytes().to_vec()).collect();
        if self.cfg.enabled {
            self.start_build();
        } else {
            self.clear();
        }
    }

    /// Drops every name, folder and watch and gives the memory back.
    pub fn clear(&mut self) {
        self.ino = None;
        self.dirs = Vec::new();
        self.entries = Vec::new();
        self.names = Vec::new();
        self.lower = Vec::new();
        self.map = IdMap::default();
        self.wd_map = HashMap::new();
        self.roots = Vec::new();
        self.queue = VecDeque::new();
        self.events = Vec::new();
        self.building = false;
        self.build_started = None;
        self.live = 0;
        self.live_dirs = 0;
        self.dead = 0;
        self.dead_dirs = 0;
        self.watches = 0;
        self.unwatched = 0;
        self.degraded = None;
        self.missing_roots.clear();
        unsafe { libc::malloc_trim(0) };
    }

    /// Starts reading every root again (startup, a changed config, a queue overflow, "rebuild").
    pub fn start_build(&mut self) {
        let cfg_roots = self.cfg.roots.clone();
        self.clear();
        match Inotify::new() {
            Ok(i) => self.ino = Some(i),
            Err(e) => self.degraded = Some(format!("inotify unavailable: {e}")),
        }
        self.building = true;
        self.build_started = Some(Instant::now());
        for root in cfg_roots {
            let path: Box<[u8]> = root.as_os_str().as_bytes().into();
            if self.exclude.contains(&path) {
                continue;
            }
            let meta = match std::fs::metadata(&root) {
                Ok(m) if m.is_dir() => m,
                _ => {
                    self.missing_roots.push(root.to_string_lossy().into_owned());
                    continue;
                }
            };
            let d = self.dirs.len() as u32;
            self.dirs.push(Dir { path, entry: NONE, dev: meta.dev(), wd: -1, depth: 0, alive: true, pruned: false, children: Vec::new() });
            self.live_dirs += 1;
            self.roots.push(d);
            self.queue.push_back(d);
        }
        self.last_update_ms = now_ms();
    }

    // ---- names -------------------------------------------------------------------------------

    fn entry_name(&self, e: u32) -> &[u8] {
        let en = &self.entries[e as usize];
        &self.names[en.name_off as usize..en.name_off as usize + en.name_len as usize]
    }

    pub fn entry_path(&self, e: u32) -> Vec<u8> {
        join(&self.dirs[self.entries[e as usize].dir as usize].path, self.entry_name(e))
    }

    fn lookup(&self, dir: u32, name: &[u8]) -> Option<u32> {
        let check = |e: u32| self.entries[e as usize].dir == dir && self.entry_name(e) == name;
        match self.map.get(&name_key(dir, name))? {
            Slot::One(e) => check(*e).then_some(*e),
            Slot::Many(v) => v.iter().copied().find(|&e| check(e)),
        }
    }

    fn map_insert(&mut self, key: u64, e: u32) {
        match self.map.get_mut(&key) {
            None => {
                self.map.insert(key, Slot::One(e));
            }
            Some(slot) => match slot {
                Slot::One(old) => {
                    let old = *old;
                    *slot = Slot::Many(vec![old, e]);
                }
                Slot::Many(v) => v.push(e),
            },
        }
    }

    fn map_remove(&mut self, key: u64, e: u32) {
        let gone = match self.map.get_mut(&key) {
            Some(Slot::One(x)) => *x == e,
            Some(Slot::Many(v)) => {
                v.retain(|&x| x != e);
                v.is_empty()
            }
            None => false,
        };
        if gone {
            self.map.remove(&key);
        }
    }

    fn skip_name(&self, name: &[u8]) -> bool {
        if name.is_empty() || (!self.cfg.show_hidden && name[0] == b'.') || self.skip_names.contains(name) {
            return true;
        }
        self.suffixes.iter().any(|s| name.len() >= s.len() && name[name.len() - s.len()..].eq_ignore_ascii_case(s))
    }

    fn is_marker(&self, name: &[u8]) -> bool {
        self.markers.iter().any(|m| &**m == name)
    }

    fn add_entry(&mut self, dir: u32, name: &[u8], folder: bool) -> u32 {
        let e = self.entries.len() as u32;
        let name_off = self.names.len() as u32;
        self.names.extend_from_slice(name);
        let lower_off = self.lower.len() as u32;
        lowercase_into(name, &mut self.lower);
        let lower_len = (self.lower.len() as u32 - lower_off) as u16;
        self.lower.push(b'/');
        self.entries.push(Entry {
            dir,
            child: NONE,
            name_off,
            lower_off,
            name_len: name.len() as u16,
            depth: self.dirs[dir as usize].depth,
            lower_len,
            flags: ALIVE | if folder { FOLDER } else { 0 },
        });
        self.map_insert(name_key(dir, name), e);
        self.dirs[dir as usize].children.push(e);
        self.live += 1;
        self.last_update_ms = now_ms();
        e
    }

    /// Adds a child of `dir` found by listing or by an event; a folder gets its own record and
    /// is queued for listing (its watch is added when it is listed, before reading it).
    fn add_child(&mut self, dir: u32, name: &[u8], folder: bool) {
        if self.skip_name(name) {
            return;
        }
        let parent_path = &self.dirs[dir as usize].path;
        let mut child_path: Option<Vec<u8>> = None;
        if self.special_parents.contains(parent_path) {
            let p = join(parent_path, name);
            if self.exclude.contains(p.as_slice()) {
                return;
            }
            child_path = Some(p);
        }
        if let Some(e) = self.lookup(dir, name) {
            let en = self.entries[e as usize];
            let same = en.folder() == folder && (!folder || en.child == NONE || self.dirs[en.child as usize].alive);
            if same {
                return;
            }
            self.remove_entry(e);
        }
        let e = self.add_entry(dir, name, folder);
        if !folder {
            return;
        }
        let path = child_path.unwrap_or_else(|| join(&self.dirs[dir as usize].path, name));
        if self.root_paths.contains(path.as_slice()) {
            return; // indexed as its own root
        }
        let d = self.dirs.len() as u32;
        let depth = self.dirs[dir as usize].depth.saturating_add(1);
        let dev = self.dirs[dir as usize].dev;
        self.dirs.push(Dir { path: path.into(), entry: e, dev, wd: -1, depth, alive: true, pruned: false, children: Vec::new() });
        self.live_dirs += 1;
        self.entries[e as usize].child = d;
        self.queue.push_back(d);
    }

    fn remove_entry(&mut self, e: u32) {
        let en = self.entries[e as usize];
        if !en.alive() {
            return;
        }
        let key = name_key(en.dir, self.entry_name(e));
        self.map_remove(key, e);
        if en.visible() {
            self.live -= 1;
        }
        self.entries[e as usize].flags &= !ALIVE;
        self.dead += 1;
        self.last_update_ms = now_ms();
        if en.child != NONE {
            self.remove_dir(en.child);
        }
    }

    fn remove_dir(&mut self, d: u32) {
        if !self.dirs[d as usize].alive {
            return;
        }
        self.dirs[d as usize].alive = false;
        self.live_dirs -= 1;
        self.dead_dirs += 1;
        self.drop_watch(d);
        let children = std::mem::take(&mut self.dirs[d as usize].children);
        for c in children {
            self.remove_entry(c);
        }
    }

    fn drop_watch(&mut self, d: u32) {
        let wd = self.dirs[d as usize].wd;
        if wd >= 0 {
            if let Some(ino) = &self.ino {
                ino.rm_watch(wd);
            }
            self.wd_map.remove(&wd);
            self.dirs[d as usize].wd = -1;
            self.watches -= 1;
        }
    }

    /// A marker appeared: the folder's contents go, its own name is hidden, its watch stays (so
    /// removing the marker brings everything back).
    fn prune(&mut self, d: u32) {
        let dir = &mut self.dirs[d as usize];
        if dir.pruned {
            return;
        }
        dir.pruned = true;
        let e = dir.entry;
        let children = std::mem::take(&mut dir.children);
        for c in children {
            self.remove_entry(c);
        }
        if e != NONE && self.entries[e as usize].alive() {
            self.entries[e as usize].flags |= HIDDEN;
            self.live -= 1;
        }
        self.last_update_ms = now_ms();
    }

    fn unprune(&mut self, d: u32) {
        let dir = &mut self.dirs[d as usize];
        if !dir.pruned {
            return;
        }
        dir.pruned = false;
        let e = dir.entry;
        if e != NONE && self.entries[e as usize].alive() && self.entries[e as usize].flags & HIDDEN != 0 {
            self.entries[e as usize].flags &= !HIDDEN;
            self.live += 1;
        }
        self.queue.push_back(d);
        self.last_update_ms = now_ms();
    }

    fn has_marker(&self, d: u32) -> bool {
        let path = &self.dirs[d as usize].path;
        self.markers.iter().any(|m| std::fs::symlink_metadata(as_path(&join(path, m))).is_ok())
    }

    // ---- listing -----------------------------------------------------------------------------

    fn watch(&mut self, d: u32) {
        if self.ino.is_none() {
            self.unwatched += 1;
            return;
        }
        let path = self.dirs[d as usize].path.clone();
        for _ in 0..2 {
            let added = self.ino.as_ref().map(|ino| ino.add_watch(as_path(&path))).unwrap_or(Err(std::io::Error::from_raw_os_error(libc::EBADF)));
            match added {
                Ok(wd) => match self.wd_map.get(&wd).copied() {
                    Some(other) if other != d && self.dirs[other as usize].alive => {
                        // The same folder inode is still filed under its old place (its move-away
                        // event is queued behind): drop the old place, then watch the new one.
                        if self.dirs[other as usize].entry != NONE {
                            self.remove_entry(self.dirs[other as usize].entry);
                        } else {
                            self.remove_dir(other);
                        }
                        continue;
                    }
                    Some(other) if other == d => return,
                    _ => {
                        if self.dirs[d as usize].wd >= 0 {
                            self.wd_map.remove(&self.dirs[d as usize].wd);
                            self.watches -= 1;
                        }
                        self.wd_map.insert(wd, d);
                        self.dirs[d as usize].wd = wd;
                        self.watches += 1;
                        return;
                    }
                },
                Err(e) => {
                    if e.raw_os_error() == Some(libc::ENOSPC) {
                        if self.degraded.is_none() {
                            eprintln!("appmage-file-index: inotify watch limit reached (fs.inotify.max_user_watches); some folders will not update live");
                        }
                        self.degraded = Some("inotify watch limit reached: some folders do not update live".into());
                        self.unwatched += 1;
                    }
                    return;
                }
            }
        }
    }

    fn list_dir(&mut self, d: u32) {
        if !self.dirs[d as usize].alive || self.dirs[d as usize].pruned {
            return;
        }
        let path = self.dirs[d as usize].path.clone();
        let meta = match std::fs::symlink_metadata(as_path(&path)) {
            Ok(m) if m.is_dir() => m,
            _ => return, // gone already; the parent's event removes it
        };
        let parent_dev = self.dirs[d as usize].dev;
        if (meta.dev() != parent_dev || self.dirs[d as usize].entry == NONE) && is_remote_fs(&path) {
            return; // a cloud or network mount: its name is indexed, never its contents
        }
        self.dirs[d as usize].dev = meta.dev();
        self.watch(d); // before reading, so nothing created in between is missed
        if !self.dirs[d as usize].alive {
            return;
        }
        let Ok(rd) = std::fs::read_dir(as_path(&path)) else { return };
        let mut kids: Vec<(Vec<u8>, bool)> = Vec::new();
        for item in rd.flatten() {
            let name = item.file_name().as_bytes().to_vec();
            if self.is_marker(&name) {
                self.prune(d);
                return;
            }
            let folder = item.file_type().map(|t| t.is_dir()).unwrap_or(false);
            kids.push((name, folder));
        }
        for (name, folder) in kids {
            self.add_child(d, &name, folder);
        }
    }

    /// Lists queued folders until the queue is empty (true) or the time budget is spent.
    pub fn work(&mut self, budget: Duration) -> bool {
        let start = Instant::now();
        let mut n = 0u32;
        while let Some(d) = self.queue.pop_front() {
            self.list_dir(d);
            n += 1;
            if n % 32 == 0 && start.elapsed() >= budget {
                break;
            }
        }
        let done = self.queue.is_empty();
        if done && self.building {
            self.building = false;
            self.build_ms = self.build_started.map(|s| s.elapsed().as_millis() as u64).unwrap_or(0);
            self.entries.shrink_to_fit();
            self.names.shrink_to_fit();
            self.lower.shrink_to_fit();
            self.dirs.shrink_to_fit();
            unsafe { libc::malloc_trim(0) };
            eprintln!("appmage-file-index: indexed {} names in {} folders in {} ms ({} watches)", self.live, self.live_dirs, self.build_ms, self.watches);
        }
        done
    }

    pub fn pending(&self) -> bool {
        !self.queue.is_empty()
    }

    // ---- events ------------------------------------------------------------------------------

    /// Applies every queued change event; returns how many there were.
    pub fn process_events(&mut self) -> usize {
        let Some(ino) = self.ino.as_mut() else { return 0 };
        let mut events = std::mem::take(&mut self.events);
        events.clear();
        if let Err(e) = ino.read_events(&mut events) {
            eprintln!("appmage-file-index: reading change events failed: {e}");
        }
        let n = events.len();
        let mut overflow = false;
        for ev in &events {
            if ev.mask & libc::IN_Q_OVERFLOW != 0 || ev.mask & libc::IN_UNMOUNT != 0 {
                overflow = true;
                break;
            }
            self.apply(ev);
        }
        self.events = events;
        if overflow {
            self.overflowed();
        } else if n > 0 {
            self.maybe_compact();
        }
        n
    }

    /// The kernel dropped events: nothing about the tree can be trusted, so read it again.
    pub fn overflowed(&mut self) {
        self.overflows += 1;
        eprintln!("appmage-file-index: change queue overflowed; re-reading every folder");
        self.start_build();
    }

    fn apply(&mut self, ev: &Event) {
        let Some(&d) = self.wd_map.get(&ev.wd) else { return };
        if ev.mask & libc::IN_IGNORED != 0 {
            self.wd_map.remove(&ev.wd);
            self.dirs[d as usize].wd = -1;
            self.watches -= 1;
            return;
        }
        if !self.dirs[d as usize].alive {
            return;
        }
        if ev.mask & (libc::IN_DELETE_SELF | libc::IN_MOVE_SELF) != 0 {
            if self.dirs[d as usize].entry == NONE {
                self.remove_dir(d); // a root went away; others are handled by their parent's event
            }
            return;
        }
        let folder = ev.mask & libc::IN_ISDIR != 0;
        let name = ev.name.as_slice();
        if ev.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 {
            if self.is_marker(name) {
                self.prune(d);
            } else if !self.dirs[d as usize].pruned {
                self.add_child(d, name, folder);
            }
        } else if ev.mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0 {
            if self.dirs[d as usize].pruned {
                if self.is_marker(name) && !self.has_marker(d) {
                    self.unprune(d);
                }
            } else if let Some(e) = self.lookup(d, name) {
                self.remove_entry(e);
            }
        }
    }

    /// Applies every pending change and lists every queued folder: afterwards the index matches
    /// the disk as of now. Before each search (read-your-writes) and in tests.
    pub fn settle(&mut self) {
        loop {
            let n = self.process_events();
            let had = self.pending();
            if had {
                self.work(Duration::from_secs(3600));
            }
            if n == 0 && !had {
                break;
            }
        }
    }

    /// Tests: lose every queued event, as the kernel does on overflow, then recover.
    pub fn simulate_overflow(&mut self) {
        if let Some(ino) = self.ino.as_mut() {
            let mut sink = Vec::new();
            let _ = ino.read_events(&mut sink);
        }
        self.overflowed();
    }

    // ---- compaction --------------------------------------------------------------------------

    fn maybe_compact(&mut self) {
        if self.building || !(self.dead > 100_000 || (self.dead > 4096 && self.dead > self.live / 2) || self.dead_dirs > 50_000) {
            return;
        }
        self.compact();
    }

    /// Rewrites the tables without tombstones (O(entries)); entry order is kept.
    pub fn compact(&mut self) {
        let mut dmap = vec![NONE; self.dirs.len()];
        let mut dirs = Vec::with_capacity(self.live_dirs);
        for (i, dir) in std::mem::take(&mut self.dirs).into_iter().enumerate() {
            if dir.alive {
                dmap[i] = dirs.len() as u32;
                dirs.push(Dir { children: Vec::new(), ..dir });
            }
        }
        let mut emap = vec![NONE; self.entries.len()];
        let mut entries = Vec::with_capacity(self.entries.len() - self.dead);
        let mut names = Vec::with_capacity(self.names.len());
        let mut lower = Vec::with_capacity(self.lower.len());
        for (i, en) in self.entries.iter().enumerate() {
            if !en.alive() {
                continue;
            }
            let ne = entries.len() as u32;
            emap[i] = ne;
            let name_off = names.len() as u32;
            names.extend_from_slice(&self.names[en.name_off as usize..en.name_off as usize + en.name_len as usize]);
            let lower_off = lower.len() as u32;
            lower.extend_from_slice(&self.lower[en.lower_off as usize..en.lower_off as usize + en.lower_len as usize + 1]);
            let dir = dmap[en.dir as usize];
            let child = if en.child == NONE { NONE } else { dmap[en.child as usize] };
            entries.push(Entry { dir, child, name_off, lower_off, ..*en });
            dirs[dir as usize].children.push(ne);
        }
        for dir in dirs.iter_mut() {
            if dir.entry != NONE {
                dir.entry = emap[dir.entry as usize];
            }
        }
        self.dirs = dirs;
        self.entries = entries;
        self.names = names;
        self.lower = lower;
        self.map = IdMap::default();
        for e in 0..self.entries.len() as u32 {
            let key = name_key(self.entries[e as usize].dir, self.entry_name(e));
            self.map_insert(key, e);
        }
        self.wd_map = self.wd_map.iter().filter_map(|(&wd, &d)| (dmap[d as usize] != NONE).then(|| (wd, dmap[d as usize]))).collect();
        self.roots = self.roots.iter().filter_map(|&d| (dmap[d as usize] != NONE).then(|| dmap[d as usize])).collect();
        self.queue = self.queue.iter().filter_map(|&d| (dmap[d as usize] != NONE).then(|| dmap[d as usize])).collect();
        self.dead = 0;
        self.dead_dirs = 0;
        self.compactions += 1;
        unsafe { libc::malloc_trim(0) };
    }

    // ---- search ------------------------------------------------------------------------------

    /// The folder record for an absolute path inside the index, if the index covers it.
    pub fn resolve_dir(&self, path: &[u8]) -> Option<u32> {
        let path = if path.len() > 1 && path.ends_with(b"/") { &path[..path.len() - 1] } else { path };
        let mut best: Option<u32> = None;
        for &r in &self.roots {
            let rp = &self.dirs[r as usize].path;
            let inside = path == &**rp || (path.starts_with(rp) && (rp.as_ref() == b"/" || path.get(rp.len()) == Some(&b'/')));
            if inside && self.dirs[r as usize].alive && best.is_none_or(|b| self.dirs[b as usize].path.len() < rp.len()) {
                best = Some(r);
            }
        }
        let mut d = best?;
        let rest = &path[self.dirs[d as usize].path.len()..];
        for comp in rest.split(|&b| b == b'/').filter(|c| !c.is_empty()) {
            if self.dirs[d as usize].pruned {
                return None;
            }
            let e = self.lookup(d, comp)?;
            let en = self.entries[e as usize];
            if !en.visible() || !en.folder() || en.child == NONE {
                return None;
            }
            d = en.child;
        }
        (self.dirs[d as usize].alive && !self.dirs[d as usize].pruned).then_some(d)
    }

    /// The entry holding lowercase byte `off`, searching forward from entry `from` (hits come in
    /// increasing order, so a gallop from the previous hit beats a binary search of everything).
    fn entry_at(&self, from: usize, off: usize) -> usize {
        let (mut lo, mut step) = (from, 1usize);
        let n = self.entries.len();
        while lo + step < n && self.entries[lo + step].lower_off as usize <= off {
            lo += step;
            step *= 2;
        }
        let hi = (lo + step).min(n);
        lo + self.entries[lo..hi].partition_point(|en| en.lower_off as usize <= off) - 1
    }

    /// Names containing every word of `q` (or matching it as a `*`/`?` pattern), best first:
    /// exact name, then prefix, then contains; shallower and shorter paths first.
    pub fn search(&self, q: &str, limit: usize, under: Option<&[u8]>, kind: Option<bool>) -> SearchOutcome {
        let mut out = SearchOutcome { covered: true, ..Default::default() };
        let under_path: Option<Vec<u8>> = match under {
            Some(u) => match self.resolve_dir(u) {
                Some(d) => Some(self.dirs[d as usize].path.to_vec()),
                None => {
                    out.covered = false;
                    return out;
                }
            },
            None => None,
        };
        let mut lq = Vec::new();
        lowercase_into(q.trim().as_bytes(), &mut lq);
        let glob = lq.iter().any(|&b| b == b'*' || b == b'?');
        let words: Vec<&[u8]> = if glob { Vec::new() } else { lq.split(|b| b.is_ascii_whitespace() || *b == b'/').filter(|w| !w.is_empty()).collect() };
        let full: Vec<u8> = words.join(&b' ');
        let anchor: &[u8] = if glob {
            lq.split(|&b| b == b'*' || b == b'?').max_by_key(|f| f.len()).unwrap_or(b"")
        } else {
            words.iter().copied().max_by_key(|w| w.len()).unwrap_or(b"")
        };
        if !glob && words.is_empty() {
            return out;
        }
        let others: Vec<memmem::Finder> = if words.len() > 1 { words.iter().map(|w| memmem::Finder::new(w)).collect() } else { Vec::new() };
        let mut heap: BinaryHeap<Rank> = BinaryHeap::with_capacity(limit + 1);
        let mut consider = |e: usize, heap: &mut BinaryHeap<Rank>| {
            let en = &self.entries[e];
            if !en.visible() || kind.is_some_and(|k| k != en.folder()) {
                return;
            }
            let name = &self.lower[en.lower_off as usize..en.lower_off as usize + en.lower_len as usize];
            let tier = if glob {
                if !glob_match(&lq, name) {
                    return;
                }
                if lq.first() != Some(&b'*') { 1 } else { 2 }
            } else {
                if words.len() > 1 && !others.iter().all(|f| f.find(name).is_some()) {
                    return;
                }
                let stem = name.iter().rposition(|&b| b == b'.').filter(|&i| i > 0).map(|i| &name[..i]).unwrap_or(name);
                if name == full.as_slice() || stem == full.as_slice() { 0 } else if name.starts_with(words[0]) { 1 } else { 2 }
            };
            if let Some(u) = &under_path {
                let p = &self.dirs[en.dir as usize].path;
                if !(p.as_ref() == u.as_slice() || (p.starts_with(u) && (u.as_slice() == b"/" || p.get(u.len()) == Some(&b'/')))) {
                    return;
                }
            }
            out.count += 1;
            let rank = Rank(tier, en.depth, en.name_len, e as u32);
            if heap.len() < limit {
                heap.push(rank);
            } else if heap.peek().is_some_and(|worst| rank < *worst) {
                heap.pop();
                heap.push(rank);
            }
        };
        if anchor.is_empty() {
            for e in 0..self.entries.len() {
                consider(e, &mut heap);
            }
        } else {
            let finder = memmem::Finder::new(anchor);
            let (mut pos, mut last) = (0usize, 0usize);
            while let Some(i) = finder.find(&self.lower[pos..]) {
                let e = self.entry_at(last, pos + i);
                last = e;
                consider(e, &mut heap);
                let en = &self.entries[e];
                pos = en.lower_off as usize + en.lower_len as usize + 1;
                if pos >= self.lower.len() {
                    break;
                }
            }
        }
        let mut ranked = heap.into_vec();
        ranked.sort();
        out.hits = ranked
            .into_iter()
            .map(|Rank(tier, depth, _, e)| Hit { path: self.entry_path(e), folder: self.entries[e as usize].folder(), tier, depth })
            .collect();
        out
    }

    /// Every visible name as (path, folder), sorted: what a test compares with a fresh walk.
    pub fn snapshot(&self) -> Vec<(Vec<u8>, bool)> {
        let mut v: Vec<(Vec<u8>, bool)> = (0..self.entries.len() as u32)
            .filter(|&e| self.entries[e as usize].visible())
            .map(|e| (self.entry_path(e), self.entries[e as usize].folder()))
            .collect();
        v.sort();
        v
    }

    /// Bytes held by the tables (not counting allocator overhead).
    pub fn table_bytes(&self) -> usize {
        self.entries.capacity() * std::mem::size_of::<Entry>()
            + self.names.capacity()
            + self.lower.capacity()
            + self.dirs.iter().map(|d| d.path.len() + d.children.capacity() * 4).sum::<usize>()
            + self.dirs.capacity() * std::mem::size_of::<Dir>()
            + self.map.capacity() * (8 + std::mem::size_of::<Slot>())
    }
}
