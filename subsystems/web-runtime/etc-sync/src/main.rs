// Seed and converge AppMageOS's writable /etc from immutable factory data.
//
// Rust rewrite (2026-08-18) of the former Python appmage-etc-sync: this is
// the only process on the entire boot-critical path (invoked once per boot
// from appmage-initrd-etc-setup, chrooted into the not-yet-switched-to
// sysroot) that used to pay a cold Python-interpreter-startup cost with
// nothing page-cached yet. The on-disk data set is tiny (dozens of files,
// low hundreds of KB total) so the actual hashing/copying work was never
// the bottleneck -- eliminating the interpreter is. Behavior is a direct,
// field-for-field port of the Python version; see git history for that
// implementation if a behavioral question comes up.

use glob::Pattern;
use nix::fcntl::{flock, FlockArg};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{symlink, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

type Res<T> = Result<T, String>;

fn fail<T>(message: impl Into<String>) -> Res<T> {
    Err(message.into())
}

#[derive(Debug, Clone)]
struct Record {
    path: String,
    mode: u32,
    uid: u32,
    gid: u32,
    kind: String,
    sha256: Option<String>,
    target: Option<String>,
}

impl Record {
    fn from_value(value: &Value) -> Res<Record> {
        let object = value.as_object().ok_or("invalid factory manifest record")?;
        let path = object
            .get("path")
            .and_then(Value::as_str)
            .ok_or("invalid factory manifest record")?
            .to_string();
        let kind = object
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("unsupported factory object: {path}"))?
            .to_string();
        let mut mode = object.get("mode").and_then(Value::as_u64).ok_or_else(|| format!("invalid mode for factory object: {path}"))? as u32;
        let mut uid = object.get("uid").and_then(Value::as_u64).ok_or_else(|| format!("invalid ownership for factory object: {path}"))? as u32;
        let mut gid = object.get("gid").and_then(Value::as_u64).ok_or_else(|| format!("invalid ownership for factory object: {path}"))? as u32;
        if uid >= 1000 {
            uid = 0;
        }
        if gid >= 1000 {
            gid = 0;
        }
        if path == "sudoers" || path.starts_with("sudoers.d") {
            uid = 0;
            gid = 0;
            if kind == "file" {
                mode = 0o440;
            }
        }
        let sha256 = object.get("sha256").and_then(Value::as_str).map(str::to_string);
        let target = object.get("target").and_then(Value::as_str).map(str::to_string);
        Ok(Record { path, mode, uid, gid, kind, sha256, target })
    }

    fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("path".into(), Value::String(self.path.clone()));
        map.insert("mode".into(), Value::from(self.mode));
        map.insert("uid".into(), Value::from(self.uid));
        map.insert("gid".into(), Value::from(self.gid));
        map.insert("type".into(), Value::String(self.kind.clone()));
        if let Some(sha) = &self.sha256 {
            map.insert("sha256".into(), Value::String(sha.clone()));
        }
        if let Some(target) = &self.target {
            map.insert("target".into(), Value::String(target.clone()));
        }
        Value::Object(map)
    }
}

fn load_json(path: &Path) -> Res<Value> {
    let text = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

/// Mirrors Python's `PurePosixPath` rejection of absolute paths and "."/".."
/// components -- refuses to let a manifest path escape the vendored tree.
fn validate_relative(value: &str) -> Res<Vec<String>> {
    if value.is_empty() || value.contains('\0') {
        return fail(format!("unsafe manifest path: {value:?}"));
    }
    if value.starts_with('/') {
        return fail(format!("unsafe manifest path: {value:?}"));
    }
    let parts: Vec<String> = value.split('/').filter(|p| !p.is_empty()).map(str::to_string).collect();
    if parts.is_empty() || parts.iter().any(|p| p == "." || p == "..") {
        return fail(format!("unsafe manifest path: {value:?}"));
    }
    Ok(parts)
}

fn join_relative(base: &Path, parts: &[String]) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in parts {
        path.push(part);
    }
    path
}

fn sha256_file(path: &Path) -> Res<String> {
    let mut file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|e| format!("{}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

mod hex {
    pub fn encode(bytes: impl AsRef<[u8]>) -> String {
        let mut out = String::with_capacity(bytes.as_ref().len() * 2);
        for byte in bytes.as_ref() {
            out.push_str(&format!("{byte:02x}"));
        }
        out
    }
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}

fn remove_object(path: &Path) {
    if is_symlink(path) || path.is_file() {
        let _ = fs::remove_file(path);
    } else if path.is_dir() {
        let _ = fs::remove_dir(path);
    }
}

/// Create a real directory, replacing a symlink or non-directory object.
fn ensure_directory(path: &Path, owner: Option<(u32, u32, u32)>) -> Res<()> {
    if is_symlink(path) || (path.exists() && !path.is_dir()) {
        remove_object(path);
    }
    fs::create_dir_all(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if let Some((mode, uid, gid)) = owner {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| format!("{}: {e}", path.display()))?;
        chown(path, uid, gid)?;
    }
    Ok(())
}

fn chown(path: &Path, uid: u32, gid: u32) -> Res<()> {
    use std::os::unix::fs::chown as fs_chown;
    fs_chown(path, Some(uid), Some(gid)).map_err(|e| format!("{}: {e}", path.display()))
}

fn assert_no_parent_symlinks(base: &Path, parts: &[String]) -> Res<()> {
    let mut current = base.to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        current.push(part);
        if is_symlink(&current) {
            return fail(format!("refusing vendor path through symlink: {}", parts.join("/")));
        }
    }
    Ok(())
}

fn load_autologin(path: &Path) -> Res<Option<(bool, String)>> {
    if !path.is_file() {
        return Ok(None);
    }
    let value = load_json(path)?;
    let enabled = value.get("enabled").and_then(Value::as_bool).ok_or("invalid autologin state")?;
    let username = value.get("username").and_then(Value::as_str).unwrap_or("").to_string();
    if enabled && (username.is_empty() || !username.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')) {
        return fail("invalid autologin username");
    }
    Ok(Some((enabled, username)))
}

/// installed.json is the single "has this system been made persistent"
/// marker (consolidated 2026-08-18 from three separate markers checked in
/// parallel -- see appmage-installerd.py/appmage-mark-installed).
fn render_provisioned_session(root: &Path, etc: &Path) -> Res<()> {
    let provisioned = root.join("var/lib/appmage/provisioning/installed.json").is_file();
    let autologin_path = root.join("var/lib/appmage/config/autologin.json");
    let autologin = load_autologin(&autologin_path)?;
    if !provisioned && autologin.is_none() {
        return Ok(());
    }

    let greetd = etc.join("greetd/config.toml");
    if greetd.is_file() {
        let contents = fs::read_to_string(&greetd).map_err(|e| format!("{}: {e}", greetd.display()))?;
        let mut output: Vec<String> = Vec::new();
        let mut skipping = false;
        for line in contents.lines() {
            let stripped = line.trim();
            if stripped == "[initial_session]" {
                skipping = true;
                continue;
            }
            if skipping && stripped.starts_with('[') && stripped.ends_with(']') {
                skipping = false;
            }
            if !skipping {
                output.push(line.to_string());
            }
        }
        if let Some((true, username)) = &autologin {
            output.push(String::new());
            output.push("[initial_session]".to_string());
            output.push("command = \"/usr/local/bin/appmage-start-session\"".to_string());
            output.push(format!("user = \"{username}\""));
        }
        let mut text = output.join("\n");
        while text.ends_with('\n') || text.ends_with(' ') {
            text.pop();
        }
        text.push('\n');
        let temporary = greetd.with_file_name(format!(".{}.session.tmp", greetd.file_name().unwrap().to_string_lossy()));
        fs::write(&temporary, text).map_err(|e| format!("{}: {e}", temporary.display()))?;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o644)).map_err(|e| format!("{}: {e}", temporary.display()))?;
        fs::rename(&temporary, &greetd).map_err(|e| format!("{}: {e}", greetd.display()))?;
    }

    let wants = etc.join("systemd/user/graphical-session.target.wants");
    let etc_metadata = fs::metadata(etc).map_err(|e| format!("{}: {e}", etc.display()))?;
    ensure_directory(&wants, Some((0o755, etc_metadata.uid(), etc_metadata.gid())))?;
    let desktop = wants.join("appmage-desktop-shell.service");
    let _ = fs::remove_file(&desktop);
    symlink("/usr/lib/systemd/user/appmage-desktop-shell.service", &desktop).map_err(|e| format!("{}: {e}", desktop.display()))?;
    Ok(())
}

fn walk_sorted(root: &Path) -> Res<Vec<PathBuf>> {
    let mut out = Vec::new();
    walk_rec(root, &mut out)?;
    out.sort();
    Ok(out)
}

fn walk_rec(dir: &Path, out: &mut Vec<PathBuf>) -> Res<()> {
    let entries = fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|e| format!("{}: {e}", path.display()))?;
        out.push(path.clone());
        if file_type.is_dir() && !file_type.is_symlink() {
            walk_rec(&path, out)?;
        }
    }
    Ok(())
}

fn matches_any(relative: &str, patterns: &[Pattern]) -> bool {
    patterns.iter().any(|pattern| pattern.matches(relative))
}

fn generate_manifest(factory: &Path, manifest_path: &Path, preserve: &[Pattern]) -> Res<()> {
    let mut objects: Vec<Value> = Vec::new();
    for path in walk_sorted(factory)? {
        let relative = path.strip_prefix(factory).unwrap().to_string_lossy().replace('\\', "/");
        if matches_any(&relative, preserve) {
            continue;
        }
        let metadata = fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut mode = metadata.mode() & 0o7777;
        let mut uid = metadata.uid();
        let mut gid = metadata.gid();
        if uid >= 1000 {
            uid = 0;
        }
        if gid >= 1000 {
            gid = 0;
        }
        if relative == "sudoers" || relative.starts_with("sudoers.d") {
            uid = 0;
            gid = 0;
            if metadata.is_file() {
                mode = 0o440;
            }
        }
        let mut record = Record {
            path: relative,
            mode,
            uid,
            gid,
            kind: String::new(),
            sha256: None,
            target: None,
        };
        if metadata.file_type().is_symlink() {
            record.kind = "symlink".into();
            record.target = Some(fs::read_link(&path).map_err(|e| format!("{}: {e}", path.display()))?.to_string_lossy().to_string());
        } else if metadata.is_dir() {
            record.kind = "directory".into();
        } else if metadata.is_file() {
            record.kind = "file".into();
            record.sha256 = Some(sha256_file(&path)?);
        } else {
            continue;
        }
        objects.push(record.to_value());
    }
    let manifest = serde_json::json!({
        "schemaVersion": 1,
        "factory": "/usr/share/factory/etc",
        "objects": objects,
    });
    let temporary = manifest_path.with_extension("tmp");
    let mut text = serde_json::to_string(&manifest).map_err(|e| e.to_string())?;
    text.push('\n');
    fs::write(&temporary, text).map_err(|e| format!("{}: {e}", temporary.display()))?;
    fs::rename(&temporary, manifest_path).map_err(|e| format!("{}: {e}", manifest_path.display()))?;
    Ok(())
}

fn validate_manifest(manifest: &Value, factory: &Path, preserve: &[Pattern]) -> Res<()> {
    let schema_ok = manifest.get("schemaVersion").and_then(Value::as_u64) == Some(1)
        && manifest.get("factory").and_then(Value::as_str) == Some("/usr/share/factory/etc");
    if !schema_ok {
        return fail("unsupported factory manifest");
    }
    let objects = manifest.get("objects").and_then(Value::as_array).ok_or("unsupported factory manifest")?;
    let mut seen = std::collections::HashSet::new();
    for value in objects {
        let record = Record::from_value(value)?;
        let parts = validate_relative(&record.path)?;
        let normalized = parts.join("/");
        if seen.contains(&normalized) || matches_any(&normalized, preserve) {
            return fail(format!("invalid or preserved vendor path: {normalized}"));
        }
        seen.insert(normalized.clone());
        if record.mode > 0o7777 {
            return fail(format!("invalid mode for factory object: {normalized}"));
        }
        let source = join_relative(factory, &parts);
        match record.kind.as_str() {
            "file" => {
                let metadata = fs::symlink_metadata(&source).ok();
                let is_regular_file = metadata.as_ref().map(|m| m.is_file() && !m.file_type().is_symlink()).unwrap_or(false);
                let digest_ok = is_regular_file && sha256_file(&source).ok().as_deref() == record.sha256.as_deref();
                if !digest_ok {
                    return fail(format!("invalid factory file: {normalized}"));
                }
            }
            "directory" => {
                let metadata = fs::symlink_metadata(&source).ok();
                let ok = metadata.as_ref().map(|m| m.is_dir() && !m.file_type().is_symlink()).unwrap_or(false);
                if !ok {
                    return fail(format!("invalid factory directory: {normalized}"));
                }
            }
            "symlink" => {
                let ok = is_symlink(&source) && fs::read_link(&source).ok().map(|t| t.to_string_lossy().to_string()) == record.target;
                if !ok {
                    return fail(format!("invalid factory symlink: {normalized}"));
                }
            }
            _ => return fail(format!("unsupported factory object: {normalized}")),
        }
    }
    Ok(())
}

fn mkstemp(dir: &Path, prefix: &str) -> Res<(File, PathBuf)> {
    let pid = std::process::id();
    for attempt in 0..1000u32 {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
        let candidate = dir.join(format!("{prefix}{pid}-{nanos}-{attempt}"));
        match OpenOptions::new().write(true).create_new(true).mode(0o600).open(&candidate) {
            Ok(file) => return Ok((file, candidate)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return fail(format!("{}: {e}", candidate.display())),
        }
    }
    fail(format!("could not create a temporary file in {}", dir.display()))
}

/// Every extra fsync() here costs single-digit milliseconds of real disk
/// flush latency (measured, not estimated: ~6-10ms each on ordinary boot
/// storage) -- that dwarfs the hashing/copying work for this data set (tens
/// of KB per file) by two to three orders of magnitude. On an unmodified
/// boot every one of these files already matches the manifest, so skip the
/// write+fsync dance entirely once a cheap stat+hash confirms that; this is
/// what actually eliminates the boot-time cost this rewrite exists for, not
/// the language change itself.
fn already_matches(destination: &Path, record: &Record) -> bool {
    let Ok(metadata) = fs::symlink_metadata(destination) else { return false };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return false;
    }
    if metadata.mode() & 0o7777 != record.mode || metadata.uid() != record.uid || metadata.gid() != record.gid {
        return false;
    }
    sha256_file(destination).ok().as_deref() == record.sha256.as_deref()
}

fn atomic_file(source: &Path, destination: &Path, record: &Record) -> Res<()> {
    if already_matches(destination, record) {
        return Ok(());
    }
    let parent = destination.parent().ok_or("destination has no parent")?;
    ensure_directory(parent, None)?;
    if destination.is_dir() && !is_symlink(destination) {
        fs::remove_dir_all(destination).map_err(|e| format!("{}: {e}", destination.display()))?;
    }
    let file_name = destination.file_name().and_then(|n| n.to_str()).unwrap_or("etc-object");
    let (mut temp_file, temporary) = mkstemp(parent, &format!(".{file_name}."))?;
    let result: Res<()> = (|| {
        let mut input = File::open(source).map_err(|e| format!("{}: {e}", source.display()))?;
        io::copy(&mut input, &mut temp_file).map_err(|e| format!("{}: {e}", source.display()))?;
        temp_file.flush().map_err(|e| e.to_string())?;
        temp_file.sync_all().map_err(|e| e.to_string())?;
        let digest = sha256_file(&temporary)?;
        if Some(digest.as_str()) != record.sha256.as_deref() {
            return fail(format!("factory digest mismatch: {}", record.path));
        }
        fs::set_permissions(&temporary, fs::Permissions::from_mode(record.mode)).map_err(|e| e.to_string())?;
        chown(&temporary, record.uid, record.gid)?;
        fs::rename(&temporary, destination).map_err(|e| format!("{}: {e}", destination.display()))?;
        let directory = File::open(parent).map_err(|e| e.to_string())?;
        directory.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn apply_object(factory: &Path, etc: &Path, record: &Record) -> Res<()> {
    let parts = validate_relative(&record.path)?;
    assert_no_parent_symlinks(etc, &parts)?;
    let source = join_relative(factory, &parts);
    let destination = join_relative(etc, &parts);
    match record.kind.as_str() {
        "directory" => ensure_directory(&destination, Some((record.mode, record.uid, record.gid))),
        "file" => atomic_file(&source, &destination, record),
        "symlink" => {
            let parent = destination.parent().ok_or("destination has no parent")?;
            ensure_directory(parent, None)?;
            if destination.is_dir() && !is_symlink(&destination) {
                fs::remove_dir_all(&destination).map_err(|e| format!("{}: {e}", destination.display()))?;
            }
            let target = record.target.as_deref().ok_or("symlink record missing target")?;
            let temporary = destination.with_file_name(format!(".{}.link.{}", destination.file_name().unwrap().to_string_lossy(), std::process::id()));
            let _ = fs::remove_file(&temporary);
            symlink(target, &temporary).map_err(|e| format!("{}: {e}", temporary.display()))?;
            fs::rename(&temporary, &destination).map_err(|e| format!("{}: {e}", destination.display()))?;
            Ok(())
        }
        other => fail(format!("unsupported factory object: {other}")),
    }
}

struct Args {
    root: String,
    seed: bool,
    path: Vec<String>,
    generate_manifest: bool,
}

fn parse_args() -> Res<Args> {
    let mut args = Args { root: "/".to_string(), seed: false, path: Vec::new(), generate_manifest: false };
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--root" => args.root = iter.next().ok_or("--root requires a value")?,
            "--seed" => args.seed = true,
            "--path" => args.path.push(iter.next().ok_or("--path requires a value")?),
            "--generate-manifest" => args.generate_manifest = true,
            other => return fail(format!("unrecognized argument: {other}")),
        }
    }
    Ok(args)
}

/// Tells systemd that this /etc belongs to the /usr of this image, as systemd-update-done would at the end of the start.
/// Only for an /etc that was just made from the factory copy: the linker's cache and the accounts in it are the image's
/// own, so ldconfig and systemd-sysusers have nothing to do. An /etc that was there before keeps its older mark, and
/// systemd runs them once after an update, as intended.
/// writable-etc-ownership-and-materialization.md, "What systemd does once per image".
fn mark_up_to_date(root: &Path, etc: &Path) -> Res<()> {
    if !fs::metadata(etc.join("ld.so.cache")).map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(());
    }
    let usr = fs::metadata(root.join("usr")).map_err(|e| format!("usr: {e}"))?;
    let mark = etc.join(".updated");
    let text = format!("# Written by appmage-etc-sync: this /etc was made from the /usr with this modification time.\nTIMESTAMP_NSEC={}\n",
        i128::from(usr.mtime()) * 1_000_000_000 + i128::from(usr.mtime_nsec()));
    fs::write(&mark, text).map_err(|e| format!("{}: {e}", mark.display()))?;
    filetime::set_file_mtime(&mark, filetime::FileTime::from_last_modification_time(&usr)).map_err(|e| format!("{}: {e}", mark.display()))
}

fn run() -> Res<()> {
    apply(parse_args()?)
}

fn apply(args: Args) -> Res<()> {
    let root = fs::canonicalize(&args.root).unwrap_or_else(|_| PathBuf::from(&args.root));
    let factory = root.join("usr/share/factory/etc");
    let etc = root.join("etc");
    let state = root.join("var/lib/appmage/etc-state");
    let manifest_path = root.join("usr/lib/appmage/etc-vendor-manifest.json");
    let preserve_path = root.join("usr/lib/appmage/etc-preserve-patterns.json");
    let applied_path = state.join("applied-vendor-manifest.json");
    // The materializer also runs before switch-root. Keep its lock beside the
    // writable transaction ledger; the host's /run is not available there yet.
    let lock_path = state.join("materialize.lock");

    fs::create_dir_all(&state).map_err(|e| format!("{}: {e}", state.display()))?;
    let lock_file = OpenOptions::new().create(true).write(true).truncate(true).open(&lock_path).map_err(|e| format!("{}: {e}", lock_path.display()))?;
    flock(lock_file.as_raw_fd(), FlockArg::LockExclusive).map_err(|e| format!("flock {}: {e}", lock_path.display()))?;

    let preserve_document = load_json(&preserve_path)?;
    let preserve: Vec<Pattern> = preserve_document
        .get("patterns")
        .and_then(Value::as_array)
        .ok_or("invalid preserve-pattern manifest")?
        .iter()
        .map(|v| v.as_str().unwrap_or_default().to_string())
        .map(|p| Pattern::new(&p).map_err(|e| e.to_string()))
        .collect::<Res<Vec<Pattern>>>()?;

    if args.generate_manifest {
        if !root.join("usr/lib/appmage/development-mode").is_file() {
            return fail("manifest generation is restricted to development images");
        }
        generate_manifest(&factory, &manifest_path, &preserve)?;
    }

    let manifest = load_json(&manifest_path)?;
    if !factory.is_dir() {
        return fail("invalid factory configuration");
    }
    validate_manifest(&manifest, &factory, &preserve)?;

    ensure_directory(&etc, None)?;
    let etc_metadata = fs::metadata(&etc).map_err(|e| format!("{}: {e}", etc.display()))?;
    ensure_directory(&state, Some((0o700, etc_metadata.uid(), etc_metadata.gid())))?;

    let made_now = args.seed && !etc.join("passwd").exists();
    if args.seed {
        for source in walk_sorted(&factory)? {
            let relative = source.strip_prefix(&factory).unwrap();
            let destination = etc.join(relative);
            if destination.exists() || is_symlink(&destination) {
                continue;
            }
            let metadata = fs::symlink_metadata(&source).map_err(|e| format!("{}: {e}", source.display()))?;
            if metadata.file_type().is_symlink() {
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
                }
                let target = fs::read_link(&source).map_err(|e| format!("{}: {e}", source.display()))?;
                symlink(&target, &destination).map_err(|e| format!("{}: {e}", destination.display()))?;
            } else if metadata.is_dir() {
                fs::create_dir_all(&destination).map_err(|e| format!("{}: {e}", destination.display()))?;
                copy_stat(&source, &destination)?;
            } else if metadata.is_file() {
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
                }
                fs::copy(&source, &destination).map_err(|e| format!("{}: {e}", destination.display()))?;
                copy_stat(&source, &destination)?;
            }
        }
    }

    let selected: std::collections::HashSet<String> = args.path.iter().cloned().collect();
    let objects = manifest.get("objects").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut new_records: BTreeMap<String, Record> = BTreeMap::new();
    for value in &objects {
        let record = Record::from_value(value)?;
        new_records.insert(record.path.clone(), record);
    }
    let mut old_records: BTreeMap<String, Record> = BTreeMap::new();
    if applied_path.is_file() && selected.is_empty() {
        let old = load_json(&applied_path)?;
        if let Some(objects) = old.get("objects").and_then(Value::as_array) {
            for value in objects {
                if let Ok(record) = Record::from_value(value) {
                    old_records.insert(record.path.clone(), record);
                }
            }
        }
    }

    let mut to_remove: Vec<String> = old_records.keys().filter(|k| !new_records.contains_key(*k)).cloned().collect();
    to_remove.sort();
    to_remove.reverse();
    for relative in to_remove {
        if matches_any(&relative, &preserve) {
            continue;
        }
        let parts = validate_relative(&relative)?;
        remove_object(&join_relative(&etc, &parts));
    }

    for (relative, record) in &new_records {
        if !selected.is_empty() && !selected.contains(relative) {
            continue;
        }
        apply_object(&factory, &etc, record)?;
    }

    render_provisioned_session(&root, &etc)?;

    if selected.is_empty() {
        let temporary = applied_path.with_extension("tmp");
        let mut text = serde_json::to_string(&manifest).map_err(|e| e.to_string())?;
        text.push('\n');
        let mut file = File::create(&temporary).map_err(|e| format!("{}: {e}", temporary.display()))?;
        file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temporary, &applied_path).map_err(|e| format!("{}: {e}", applied_path.display()))?;
    }

    // Last, so that a start that was cut off leaves no mark. Without it the start is only slower.
    if made_now {
        if let Err(message) = mark_up_to_date(&root, &etc) {
            eprintln!("not marked as up to date: {message}");
        }
    }

    Ok(())
}

/// Mirrors `shutil.copystat(..., follow_symlinks=False)`: mode + timestamps,
/// never ownership (destination inherits the process's own uid/gid, matching
/// the Python behavior this replaces exactly).
fn copy_stat(source: &Path, destination: &Path) -> Res<()> {
    let metadata = fs::symlink_metadata(source).map_err(|e| format!("{}: {e}", source.display()))?;
    fs::set_permissions(destination, fs::Permissions::from_mode(metadata.mode() & 0o7777)).map_err(|e| format!("{}: {e}", destination.display()))?;
    let accessed = filetime::FileTime::from_last_access_time(&metadata);
    let modified = filetime::FileTime::from_last_modification_time(&metadata);
    filetime::set_file_times(destination, accessed, modified).map_err(|e| format!("{}: {e}", destination.display()))?;
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An image with a factory /etc, and an empty /etc.
    fn image(name: &str, cache: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("appmage-etc-sync-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for dir in ["etc", "usr/share/factory/etc", "usr/lib/appmage"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(root.join("usr/share/factory/etc/passwd"), "root:x:0:0::/root:/bin/bash\n").unwrap();
        fs::write(root.join("usr/share/factory/etc/ld.so.cache"), cache).unwrap();
        fs::write(root.join("usr/lib/appmage/etc-preserve-patterns.json"), r#"{"schemaVersion":1,"patterns":["passwd"]}"#).unwrap();
        fs::write(root.join("usr/lib/appmage/etc-vendor-manifest.json"), r#"{"schemaVersion":1,"factory":"/usr/share/factory/etc","objects":[]}"#).unwrap();
        filetime::set_file_mtime(root.join("usr"), filetime::FileTime::from_unix_time(1_790_000_000, 123_456_789)).unwrap();
        root
    }

    fn start(root: &Path) {
        apply(Args { root: root.to_string_lossy().into(), seed: true, path: Vec::new(), generate_manifest: false }).unwrap();
    }

    /// systemd's ConditionNeedsUpdate=/etc (src/shared/condition.c): no mark, or one older than /usr.
    fn needs_update(root: &Path) -> bool {
        let time = |path: &str| fs::metadata(root.join(path)).map(|m| (m.mtime(), m.mtime_nsec())).ok();
        time("etc/.updated").is_none_or(|mark| time("usr").unwrap() > mark)
    }

    #[test]
    fn an_etc_made_now_is_up_to_date() {
        let root = image("new", "cache");
        start(&root);
        assert!(!needs_update(&root), "ldconfig would run at every start of a live drive");
        assert!(fs::read_to_string(root.join("etc/.updated")).unwrap().contains("TIMESTAMP_NSEC=1790000000123456789\n"));
        assert_eq!(fs::read_to_string(root.join("etc/ld.so.cache")).unwrap(), "cache");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_older_etc_is_updated_after_a_new_image() {
        let root = image("update", "cache");
        start(&root);
        filetime::set_file_mtime(root.join("usr"), filetime::FileTime::from_unix_time(1_800_000_000, 0)).unwrap();
        start(&root);
        assert!(needs_update(&root), "new accounts of the new image would be missing");
        // A computer from before this mark existed.
        fs::remove_file(root.join("etc/.updated")).unwrap();
        start(&root);
        assert!(needs_update(&root));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn without_a_cache_from_the_image_ldconfig_runs() {
        let root = image("empty", "");
        start(&root);
        assert!(needs_update(&root));
        fs::remove_dir_all(root).unwrap();
    }
}
