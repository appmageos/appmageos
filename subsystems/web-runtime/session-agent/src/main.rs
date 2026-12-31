use dbus::blocking::Connection;
use nix::sys::socket::{getsockopt, sockopt::PeerCredentials};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const ROOT_BUS: &str = "org.appmage.Root1";
const ROOT_PATH: &str = "/org/appmage/Root1";
const ROOT_IFACE: &str = "org.appmage.Root1";
// Room for an Assistant root script (32 KiB, JSON-escaped) in one request.
const MAX_REQUEST_BYTES: u64 = 128 * 1024;
/// This computer's recovery key and automatic unlock (disk-encryption-and-home-storage.md §5.8):
/// each needs its own one-time approval for this scope; the administrator window (which the
/// Assistant's agent.run-privileged also opens) never runs them.
const DISK_KEY_SCOPE: &str = "disk.recovery-key";
/// Longest password Root1 reads (password_check.py MAX_BYTES); far below a pipe's buffer.
const MAX_PASSWORD_BYTES: usize = 4096;

/// The scope whose one-time approval VERB needs, if it needs one.
fn one_time_scope(args: &[String]) -> Option<&'static str> {
    match args.first().map(String::as_str) {
        Some("disk-recovery-key-show" | "disk-recovery-key-rotate" | "disk-tpm-reseal") => Some(DISK_KEY_SCOPE),
        _ => None,
    }
}

/// Take the one-time approval for SCOPE: true when it was armed and unexpired. Always spent.
fn take_one_time_grant(grants: &std::sync::Mutex<std::collections::HashMap<String, u64>>, scope: &str) -> bool {
    let mut grants = grants.lock().unwrap_or_else(|e| e.into_inner());
    grants.remove(scope).is_some_and(|expires_at| expires_at > now_ms())
}

/// Whether a Run may go to Root1: a one-time verb only with its own approval (spent here), any
/// other verb with the administrator window or as a user-first operation.
fn run_allowed(
    args: &[String],
    admin_window: u64,
    grants: &std::sync::Mutex<std::collections::HashMap<String, u64>>,
) -> bool {
    match one_time_scope(args) {
        Some(scope) => take_one_time_grant(grants, scope),
        None => admin_window > now_ms() || is_user_first_operation(args),
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Request {
    /// The person's password for `scopes`. Root1 checks it and opens the approval; `digests`
    /// names the root jobs it covers.
    Authenticate { password: String, scopes: Vec<String>, digests: Option<Vec<String>> },
    /// Closes every approval but `keep` (scope -> expiry), which can only be shortened.
    Revoke {
        #[serde(default)]
        keep: std::collections::BTreeMap<String, u64>,
    },
    Run { args: Vec<String> },
    ReadAppImage { payload: String },
}

#[derive(Serialize)]
struct Response {
    ok: bool,
    result: Option<String>,
    error: Option<String>,
    /// The last part of Root1's error name (Authenticate, Run), so the caller need not read the text.
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
}

impl Response {
    fn done(result: String) -> Self { Response { ok: true, result: Some(result), error: None, code: None } }
    fn failed(error: impl Into<String>) -> Self { Response { ok: false, result: None, error: Some(error.into()), code: None } }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Only the session server's own main process may call. Its cgroup alone is not
/// enough: every Terminal tab and every unsandboxed Assistant command is a child process in
/// that same cgroup, and an open approval is used on this caller's word. The caller must be the
/// service's MainPID.
fn caller_is_session_server(stream: &UnixStream) -> Result<(), String> {
    let credentials = getsockopt(&stream.as_fd(), PeerCredentials).map_err(|e| e.to_string())?;
    let uid = unsafe { nix::libc::geteuid() };
    let cgroup = fs::read_to_string(format!("/proc/{}/cgroup", credentials.pid()))
        .map_err(|e| format!("cannot inspect caller cgroup: {e}"))?;
    let main_pid = session_server_main_pid(uid)?;
    caller_allowed(credentials.uid(), uid, &cgroup, credentials.pid(), main_pid)
}

fn caller_allowed(caller_uid: u32, uid: u32, cgroup: &str, caller_pid: i32, main_pid: u32) -> Result<(), String> {
    if caller_uid != uid {
        return Err("session agent caller uid does not match".into());
    }
    if !cgroup.contains(&format!("user-session-server@{uid}.service")) {
        return Err("session agent only accepts the per-user session server".into());
    }
    if main_pid == 0 || caller_pid <= 0 || caller_pid as u32 != main_pid {
        return Err("session agent only accepts the session server's main process".into());
    }
    Ok(())
}

/// MainPID of user-session-server@<uid>.service, from systemd (readable without privileges).
fn session_server_main_pid(uid: u32) -> Result<u32, String> {
    use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
    let connection = Connection::new_system().map_err(|e| e.to_string())?;
    let manager = connection.with_proxy("org.freedesktop.systemd1", "/org/freedesktop/systemd1", Duration::from_secs(5));
    let (path,): (dbus::Path<'static>,) = manager
        .method_call("org.freedesktop.systemd1.Manager", "GetUnit", (format!("user-session-server@{uid}.service"),))
        .map_err(|e| format!("cannot find the session server unit: {e}"))?;
    let unit = connection.with_proxy("org.freedesktop.systemd1", path, Duration::from_secs(5));
    unit.get("org.freedesktop.systemd1.Service", "MainPID")
        .map_err(|e| format!("cannot read the session server's main process: {e}"))
}

// Home folders an Android Box may attach as Android's own standard folders
// (Root1 android_storage.STANDARD is the authority; this is a first filter).
const ANDROID_STANDARD: [&str; 5] = ["Downloads", "Documents", "Pictures", "Music", "Videos"];

fn android_folders(payload: &str) -> bool { android_grants(payload, false) }

// move-folders: only standard grants, each moving Android's files into the home folder.
fn android_move(payload: &str) -> bool { android_grants(payload, true) }

fn android_grants(payload: &str, standard_only: bool) -> bool {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Grant {
        id: String,
        mode: String,
        device: String,
        inode: String,
        standard: Option<bool>,
    }
    if payload.len() > 49152 { return false; }
    let Ok(items) = serde_json::from_str::<Vec<Grant>>(payload) else { return false };
    if !(1..=32).contains(&items.len()) { return false; }
    let mut seen = Vec::<String>::new();
    for grant in items {
        let path = format!("{}/", grant.id.to_lowercase());
        let standard = match grant.standard {
            None => false,
            Some(true) if ANDROID_STANDARD.contains(&grant.id.as_str()) => true,
            Some(_) => return false,
        };
        if standard_only && !standard { return false; }
        if !matches!(grant.mode.as_str(), "ro" | "rw")
            || [&grant.device, &grant.inode].iter().any(|n| n.is_empty() || n.len() > 20 || !n.bytes().all(|b| b.is_ascii_digit()))
            || grant.id.chars().count() > 240 || path.starts_with("desktop/")
            || grant.id.split('/').any(|part| part.is_empty() || part.len() > 255
                || part.starts_with('.') || part != part.trim()
                || part.chars().any(|c| c.is_control() || r#",:"\<>|?*"#.contains(c)))
            || seen.iter().any(|key| key.starts_with(&path) || path.starts_with(key))
        { return false; }
        seen.push(path);
    }
    true
}

fn android_lease(args: &[String]) -> bool {
    let [verb, action, id, display] = args else { return false };
    verb == "android-box"
        && (matches!(action.as_str(), "configure" | "versions" | "theme-dark" | "theme-light" | "claim" | "check" | "check-data" | "release" | "verify" | "start-vanilla" | "start-gapps" | "start-vanilla-camera" | "start-gapps-camera" | "delete-data" | "stop" | "freeze" | "unfreeze")
            || action.strip_prefix("folders:").is_some_and(android_folders)
            || action.strip_prefix("move-folders:").is_some_and(android_move)
            || action.strip_prefix("remove:").is_some_and(|package| {
                package.len() <= 255 && package.contains('.') && package.split('.').all(|part| {
                    part.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                })
            }))
        && id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' }
            else { byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase() }
        })
        && display.strip_prefix("wayland-").is_some_and(|s| {
            (1..=6).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
        })
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_account_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 31
        && value.chars().enumerate().all(|(index, c)| {
            c.is_ascii_lowercase() || c == '_' || (index > 0 && (c.is_ascii_digit() || c == '-'))
        })
}

/// A home folder limit: {"bytes": <whole number>} or {"bytes": null}, nothing else.
fn valid_home_limit_payload(value: &str) -> bool {
    if value.len() > 64 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    object.len() == 1
        && match object.get("bytes") {
            Some(serde_json::Value::Null) => true,
            Some(value) => value.as_u64().is_some(),
            None => false,
        }
}

/// A person's UID, digits only (CacheClear): an ordinary account, or one of homed's own range,
/// which is where every account made in Settings is (cache_admin.person).
fn valid_cache_uid(value: &str) -> bool {
    !value.is_empty() && value.len() <= 5 && value.bytes().all(|b| b.is_ascii_digit())
        && value.parse::<u32>().is_ok_and(|uid| (1000..60000).contains(&uid) || (60001..=60513).contains(&uid))
}

/// The name of one kept entry of a removed account (account_journal.TARGET):
/// `<account uuid|"leftover">-<uuid>`, plain lower-case hex. Never a path.
fn valid_removed_account(value: &str) -> bool {
    let hex = |text: &str| text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    value.split_once('-').is_some_and(|(whose, which)| (whose == "leftover" || hex(whose)) && hex(which))
}

/// The scale kept for each connected screen, for the sign-in screen: connector names and the
/// steps Settings offers, nothing else. Root1 checks it again (appmage_dbus_server/sign_in_scale.py).
/// The name of a monitor's connector, like "HDMI-A-1".
fn is_connector(name: &str) -> bool {
    name.len() <= 20
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && name.rsplit_once('-').is_some_and(|(kind, number)| {
            !kind.is_empty() && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
        })
}

/// {"output"} reads an external monitor's brightness, {"output", "percent"} sets it.
fn valid_monitor_brightness(value: &str) -> bool {
    if value.len() > 256 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let percent = object.get("percent");
    object.len() == 1 + usize::from(percent.is_some())
        && object.get("output").and_then(|v| v.as_str()).is_some_and(is_connector)
        && percent.is_none_or(|v| v.as_u64().is_some_and(|n| n <= 100))
}

fn valid_sign_in_scale(value: &str) -> bool {
    if value.len() > 2048 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    object.len() == 1
        && object.get("screens").and_then(|v| v.as_array()).is_some_and(|screens| {
            (1..=8).contains(&screens.len())
                && screens.iter().all(|screen| {
                    screen.as_object().is_some_and(|entry| entry.len() == 2)
                        && screen.get("output").and_then(|v| v.as_str()).is_some_and(is_connector)
                        && screen.get("scale").and_then(|v| v.as_f64())
                            .is_some_and(|scale| [1.0, 1.25, 1.5, 1.75, 2.0].contains(&scale))
                })
        })
}

/// Light or dark for the login screen, and nothing else: it follows the person at this computer without
/// an approval. Root1 checks it again (authorization.is_login_theme).
fn login_theme_only(value: &str) -> bool {
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    object.len() == 1
        && object.get("settings").and_then(|v| v.as_object()).is_some_and(|settings| {
            settings.len() == 1 && settings.get("theme").and_then(|v| v.as_str()).is_some_and(|theme| matches!(theme, "dark" | "light"))
        })
}

/// The login screen's settings and background: the two known parts, bounded. Root1 checks every value
/// (appmage_dbus_server/login_screen.py).
fn valid_login_screen(value: &str) -> bool {
    value.len() <= 16 * 1024
        && matches!(serde_json::from_str(value), Ok(serde_json::Value::Object(object))
            if !object.is_empty() && object.iter().all(|(part, values)| {
                matches!(part.as_str(), "settings" | "background") && values.as_object().is_some_and(|v| !v.is_empty())
            }))
}

/// The picture at `path`, read as this person into a sealed memory file: Root1 opens no path a person
/// names, and what it gets can no longer change.
fn sealed_picture(path: &str) -> Result<dbus::arg::OwnedFd, String> {
    use nix::libc;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::OpenOptionsExt;
    const MAX_PICTURE: u64 = 40 * 1024 * 1024;
    let failed = |e: std::io::Error| format!("the picture could not be read: {e}");
    let file = fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(path).map_err(failed)?;
    if !file.metadata().map_err(failed)?.is_file() {
        return Err("the picture is not a file".into());
    }
    let raw = unsafe { libc::memfd_create(c"login-picture".as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if raw < 0 {
        return Err(failed(std::io::Error::last_os_error()));
    }
    let mut memory = unsafe { fs::File::from_raw_fd(raw) };
    let size = std::io::copy(&mut file.take(MAX_PICTURE + 1), &mut memory).map_err(failed)?;
    if size == 0 || size > MAX_PICTURE {
        return Err("the picture is empty or too large".into());
    }
    let seals = libc::F_SEAL_SEAL | libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_WRITE;
    if unsafe { libc::fcntl(memory.as_raw_fd(), libc::F_ADD_SEALS, seals) } != 0 {
        return Err(failed(std::io::Error::last_os_error()));
    }
    Ok(dbus::arg::OwnedFd::from(std::os::fd::OwnedFd::from(memory)))
}

fn valid_uid(value: &str) -> bool {
    (1..=10).contains(&value.len()) && value.chars().all(|c| c.is_ascii_digit())
}

fn valid_job_id(value: &str) -> bool {
    value.len() == 36
        && value.chars().enumerate().all(|(index, c)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                c == '-'
            } else {
                c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
            }
        })
}

/// Account / online-account identifier. Root1 job records are UUIDs, but
/// storage account ids are opaque slugs such as `acc_backblaze-b2_ab12cd_ef34`
/// (this is the second branch of the StorageRpc `id` schema). Bound to the same
/// safe character class and length as that schema.
fn valid_account_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// User-first storage verbs whose authority is Root1's own per-UID
/// `enforce_authorization` (auth.py): a caller may create/manage resources they
/// own with no prior elevation; cross-user / all-users / device assignments
/// still return REQUIRE_ELEVATION there and are refused unless the session
/// holds an active elevation grant. These are forwarded even without a local
/// grant so the "user operations need no administrator password" contract
/// actually holds; every other verb still requires the grant.
fn get_session_username() -> Option<String> {
    let uid = unsafe { nix::libc::geteuid() };
    unsafe {
        let pw = nix::libc::getpwuid(uid);
        if !pw.is_null() && !(*pw).pw_name.is_null() {
            if let Ok(name) = std::ffi::CStr::from_ptr((*pw).pw_name).to_str() {
                return Some(name.to_string());
            }
        }
    }
    std::env::var("USER").ok()
}

fn is_user_first_operation(args: &[String]) -> bool {
    if android_lease(args) { return true; }
    if args.len() == 2 && args[0] == "login-screen-set" { return login_theme_only(&args[1]); }
    // One's own photo on the sign-in screen. Taking somebody else's away names a UID and needs the window.
    if args.first().is_some_and(|verb| verb == "sign-in-photo-remove") { return args.len() == 1; }
    if matches!(
        args.first().map(String::as_str),
        Some(
            // local-ai-engine-architecture.md §5: org.appmage.download.create/.cancel are
            // allow_active:yes at the polkit layer (no admin gate) -- matches the same
            // "revocable, re-downloadable shared artifact" bar as everything else in this
            // no-elevation-grant-required list. DownloadGet is deliberately NOT here: it has
            // no session_agent requirement at all in download_manager.py (ownership-uid check
            // only), so callers poll it via direct D-Bus, not through this agent.
            "download-create"
                | "download-cancel"
                // A task of the person's own; Root1 compares the owner.
                | "job-cancel"
                // Files every account uses. Root1 takes a file only under its own hash, or with a hash its
                // catalogue lists, and lets only who added a model (or an administrator) delete it.
                | "shared-asset-add"
                | "shared-model-add"
                | "shared-model-remove"
                // The installed system's first join (appmage-account-sign-in.md, "Join the computer
                // you install"): no administrator window exists at first login. Root1 accepts this
                // verb only with the installer's one-time approval for this uid, account and portal
                // (machine_agent.enroll_install), spent on the first attempt; never for a join an
                // administrator makes (remote-agent-enroll keeps the window).
                | "remote-agent-enroll-install"
                // Restart into the prepared update. Root1 looks who is signed in, or needs its own approval.
                | "system-update-apply"
                // Mount/unmount the person's own installed app image. Root1 derives
                // the path from the UID, measures fs-verity against the signed digest, polkit org.appmage.apps.mount.
                | "app-image-content"
                // The size of every account's cache, read-only (Settings storage).
                | "cache-accounts"
                // The display scale the person kept, for the sign-in screen. Root1 also
                // requires their desktop to be active on this computer's own screen.
                | "sign-in-scale-set"
                // Performance, balanced or power saver. Root1 also requires their desktop to be
                // active on this computer's own screen.
                | "power-mode-set"
                // Looks which printers are there and changes nothing. Changing one is an administrator's.
                | "printer-discover"
                // Open or eject the disk they plugged in; Root1 requires the same, and refuses every
                // disk the system uses.
                | "removable-media"
                | "sign-in-photo-set"
                // An external monitor's brightness, read or set; Root1 checks the same.
                | "monitor-brightness"
                // What removed accounts left here: names, dates and sizes, read-only (Settings storage).
                | "removed-accounts"
                | "app-image-mount"
                | "app-image-unmount"
                // Ctrl-C for the Assistant's own running root job (authorized when it
                // started; Root1 checks the job belongs to this user). A long job outlives the grant.
                | "agent-terminal-signal"
                | "storage-account-add"
                | "storage-account-import"
                | "storage-account-validate"
                | "storage-account-revoke"
                | "storage-account-sync-state"
                | "storage-drive-create"
                | "storage-drive-assign"
                | "storage-drive-enable"
                | "storage-drive-disable"
                | "storage-drive-remove"
                | "storage-drive-remove-anyway"
                | "sync-policy-create"
                | "sync-policy-create-batch"
                | "sync-policy-initialize"
                | "sync-policy-run"
                | "sync-policy-enable"
                | "sync-policy-disable"
                | "sync-policy-remove"
                | "home-sync-create"
                | "home-sync-initialize"
                | "home-sync-run"
                | "home-sync-enable"
                | "home-sync-disable"
                | "backup-create"
                | "backup-add-recovery-key"
                | "backup-initialize"
                | "backup-run"
                | "backup-enable"
                | "backup-disable"
                | "backup-remove"
                | "backup-refresh-snapshots"
                | "backup-maintain"
                | "backup-check"
                | "backup-restore-stage"
                | "backup-restore-release"
                | "backup-browse-open"
                | "backup-browse-close"
        )
    ) {
        return true;
    }
    if args.first().map(String::as_str) == Some("user-manage") {
        if let Some(action) = args.get(1).map(String::as_str) {
            if matches!(action, "profile" | "password") {
                if let Some(target_user) = args.get(2).map(String::as_str) {
                    if let Some(session_user) = get_session_username() {
                        return target_user == session_user;
                    }
                }
            }
        }
    }
    false
}

/// Asks Root1 to check the password and open the approval. The password goes over a pipe: never a
/// D-Bus string, an argument or a log line. Root1's answer: {"expiresAt": {scope: ms}}.
fn authenticate(password: &str, scopes: &[String], digests: Option<&[String]>) -> Result<String, Response> {
    if password.is_empty() || password.len() > MAX_PASSWORD_BYTES {
        return Err(Response { code: Some("BadSecret".into()), ..Response::failed("Authentication failed.") });
    }
    let mut request = serde_json::json!({ "scopes": scopes });
    if let Some(digests) = digests {
        request["digests"] = serde_json::json!(digests);
    }
    let failed = |e: String| Response::failed(e);
    let connection = Connection::new_system().map_err(|e| failed(e.to_string()))?;
    // PAM takes about 15 seconds over a wrong password; Root1 gives up at 25.
    let proxy = connection.with_proxy(ROOT_BUS, ROOT_PATH, Duration::from_secs(35));
    let (reader, mut writer) = std::io::pipe().map_err(|e| failed(e.to_string()))?;
    writer.write_all(password.as_bytes()).map_err(|e| failed(e.to_string()))?;
    drop(writer);
    let fd = dbus::arg::OwnedFd::from(std::os::fd::OwnedFd::from(reader));
    let (answer,): (String,) = proxy
        .method_call(ROOT_IFACE, "SessionElevationAuthenticate", (fd, request.to_string()))
        .map_err(|e: dbus::Error| Response {
            code: e.name().and_then(|name| name.rsplit('.').next()).map(str::to_string),
            ..Response::failed(e.message().unwrap_or("The password could not be checked.").to_string())
        })?;
    Ok(answer)
}

fn revoke_at_root(keep: &std::collections::BTreeMap<String, u64>) -> Result<(), String> {
    let keep = serde_json::to_string(keep).map_err(|e| e.to_string())?;
    let connection = Connection::new_system().map_err(|e| e.to_string())?;
    let proxy = connection.with_proxy(ROOT_BUS, ROOT_PATH, Duration::from_secs(15));
    let _: (String,) = proxy
        .method_call(ROOT_IFACE, "SessionElevationRevoke", (keep,))
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// What Root1 opened, as this agent's own first filter: (window expiry, one-time approvals).
fn opened(answer: &str) -> (u64, Vec<(String, u64)>) {
    let expiries: std::collections::BTreeMap<String, u64> = serde_json::from_str::<serde_json::Value>(answer)
        .ok()
        .and_then(|mut value| serde_json::from_value(value["expiresAt"].take()).ok())
        .unwrap_or_default();
    let window = expiries.iter().filter(|(scope, _)| scope.as_str() != DISK_KEY_SCOPE).map(|(_, at)| *at).max().unwrap_or(0);
    (window, expiries.into_iter().filter(|(scope, _)| scope == DISK_KEY_SCOPE).collect())
}

fn valid_account_state_payload(value: &str) -> bool {
    if value.len() > 2048 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    object
        .keys()
        .all(|key| matches!(key.as_str(), "accountId" | "action"))
        && object
            .get("accountId")
            .and_then(|v| v.as_str())
            .is_some_and(valid_account_ref)
        && matches!(
            object.get("action").and_then(|v| v.as_str()),
            Some("paused" | "resumed" | "removed")
        )
}

/// Only ever allows creating an `ai-model-artifact` download (local-ai-engine-architecture.md
/// §5/§5.2) through this agent path -- deliberately narrower than DownloadManager's own general
/// destination-class surface, since this is the one concrete consumer wired up so far.
fn valid_download_spec(value: &str) -> bool {
    if value.len() > 4096 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = [
        "provider", "destinationClass", "artifact", "sources", "title",
        "expectedSha256", "expectedBytes",
    ];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && matches!(object.get("provider").and_then(|v| v.as_str()), Some("http"))
        && matches!(
            object.get("destinationClass").and_then(|v| v.as_str()),
            Some("ai-model-artifact") | Some("asset-artifact")
        )
        && object.get("sources").map(|v| v.is_array()).unwrap_or(false)
}

/// {"path": an absolute path, `key`: a name}, and nothing else.
fn valid_shared_file(value: &str, key: &str) -> bool {
    if value.len() > 8192 { return false; }
    let Ok(serde_json::Value::Object(fields)) = serde_json::from_str(value) else { return false };
    fields.len() == 2
        && fields.get(key).and_then(|v| v.as_str()).is_some_and(|v| !v.is_empty() && v.len() <= 256)
        && fields.get("path").and_then(|v| v.as_str()).is_some_and(|v| v.starts_with('/') && !v.contains('\0'))
}

fn valid_content_payload(value: &str) -> bool {
    if value.len() > 512 { return false; }
    let Ok(serde_json::Value::Object(mut fields)) = serde_json::from_str(value) else { return false };
    let hex = |field: Option<serde_json::Value>, len| match field {
        Some(serde_json::Value::String(s)) => s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        _ => false,
    };
    if !matches!(fields.remove("operation").as_ref().and_then(|v| v.as_str()), Some("publish" | "retire" | "verify"))
        || !hex(fields.remove("generation"), 32) || !hex(fields.remove("sha256"), 64) {
        return false;
    }
    let Some(size) = fields.remove("size").and_then(|v| v.as_u64()) else { return false };
    if let Some(kind) = fields.remove("assetKind") {
        let theme = match kind.as_str() {
            Some("theme") => true,
            Some("widget" | "applet" | "experience") => false,
            _ => return false,
        };
        let Some(serde_json::Value::String(id)) = fields.remove("id") else { return false };
        let alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
        return (1..=262_144).contains(&size)
            && (2..=if theme { 64 } else { 48 }).contains(&id.len())
            && alnum(id.as_bytes()[0])
            && id.bytes().all(|b| alnum(b) || b == b'-' || (theme && b == b'.'))
            && fields.remove("slot").and_then(|v| v.as_u64()) == Some(1)
            && hex(fields.remove("verityDigest"), 64)
            && fields.is_empty();
    }
    (2048..=2_147_483_648).contains(&size)
        && valid_app_image_payload(&serde_json::Value::Object(fields).to_string(), true)
}

/// `{id, slot, verityDigest?}` and nothing else: a reverse-DNS id that is not an
/// OS app's, a positive slot, the image's 64-hex fs-verity digest (mount). No path ever
/// crosses this boundary.
fn valid_app_image_payload(value: &str, need_digest: bool) -> bool {
    if value.len() > 512 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = ["id", "slot", "verityDigest"];
    if !object.keys().all(|key| allowed.contains(&key.as_str())) {
        return false;
    }
    let id = object.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let parts: Vec<&str> = id.split('.').collect();
    let id_ok = id.len() <= 120
        && parts.len() >= 3
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        && parts[0].chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
        && !id.to_ascii_lowercase().starts_with("org.appmage.");
    let slot_ok = object.get("slot").and_then(|v| v.as_u64()).map(|n| (1..=1_000_000).contains(&n)).unwrap_or(false);
    let digest_ok = match object.get("verityDigest") {
        Some(serde_json::Value::String(h)) => h.len() == 64 && h.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')),
        Some(_) => false,
        None => !need_digest,
    };
    id_ok && slot_ok && digest_ok
}

/// The portal's machine enrolment as OSSupernet writes it: a small JSON object with the keys
/// Root1's machine agent reads, and the agent token (Root1 validates both again).
fn valid_agent_enrollment(config: &str, token: &str) -> bool {
    if config.len() > 8192 || token.trim().is_empty() || token.len() > 16384 || token.contains('\0') {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(config) else {
        return false;
    };
    // Keep in step with OSSupernet.attachWithEnrollment's agentConfig (a key missing here makes every
    // join fail with "unsupported privileged operation"; agent-enrollment-keys test checks both).
    let allowed = [
        "machineId", "subscriptionId", "agentManagerUrl", "portalUrl", "enrolledAt",
        // §21 #4: the account's name, for Root1's machine-wide summary every person reads.
        "accountName",
    ];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && object.get("machineId").and_then(|v| v.as_str()).is_some_and(|v| !v.is_empty() && v.len() <= 128)
        && object.get("accountName").is_none_or(|v| v.is_null() || v.as_str().is_some_and(|s| s.len() <= 200))
}

/// Empty (back to the built-in portal) or an http(s) URL without whitespace; Root1 applies its
/// own allowlist on top.
fn valid_portal_url(value: &str) -> bool {
    value.is_empty()
        || (value.len() <= 2048
            && (value.starts_with("https://") || value.starts_with("http://"))
            && !value.chars().any(|c| c.is_whitespace() || c.is_control()))
}

fn valid_update_preferences(value: &str) -> bool {
    value.len() <= 4096 && matches!(serde_json::from_str(value), Ok(serde_json::Value::Object(_)))
}

/// Milliseconds since 1970, from 2020 to 2099; Root1 checks again.
fn valid_clock(value: &str) -> bool {
    value.parse::<i64>().is_ok_and(|ms| (1_577_836_800_000..4_102_444_800_000).contains(&ms))
}

fn valid_power_mode(value: &str) -> bool {
    matches!(value, "performance" | "balanced" | "power-saver")
}

fn valid_ai_device_policy(name: &str, value: &str) -> bool {
    matches!(name, "settings" | "permission-policy")
        && value.len() <= 64 * 1024
        && matches!(serde_json::from_str(value), Ok(serde_json::Value::Object(_)))
}

fn valid_storage_payload(value: &str) -> bool {
    if value.len() > 4096 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = [
        "accountId",
        "label",
        "provider",
        "endpoint",
        "region",
        "bucket",
        "prefix",
        "accessKeyId",
        "secretAccessKey",
    ];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && matches!(
            object.get("provider").and_then(|v| v.as_str()),
            Some("s3" | "backblaze-b2")
        )
}

fn valid_drive_payload(value: &str) -> bool {
    if value.len() > 2048 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = ["label", "accountId", "assignedUid", "assignmentMode", "assignedUids", "enabled", "cacheMode"];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && object
            .get("accountId")
            .and_then(|v| v.as_str())
            .is_some_and(valid_account_ref)
        && (object.get("assignmentMode").and_then(|v| v.as_str())==Some("all-users")
            || object.get("assignedUid").and_then(|v| v.as_u64()).is_some_and(|uid|uid>0&&uid<=i32::MAX as u64)
            || object.get("assignedUids").and_then(|v|v.as_array()).is_some_and(|uids|!uids.is_empty()&&uids.len()<=256))
}

fn valid_drive_assignment_payload(value:&str)->bool {
    if value.len()>4096{return false;}
    let Ok(serde_json::Value::Object(object))=serde_json::from_str(value) else{return false;};
    object.keys().all(|key|matches!(key.as_str(),"assignmentMode"|"assignedUids"))
        && matches!(object.get("assignmentMode").and_then(|v|v.as_str()),Some("selected"|"all-users"))
        && object.get("assignedUids").and_then(|v|v.as_array()).is_some_and(|uids|uids.len()<=256&&uids.iter().all(|v|v.as_u64().is_some_and(|uid|uid>0&&uid<=i32::MAX as u64)))
}

fn valid_sync_payload(value: &str) -> bool {
    if value.len() > 4096 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = [
        "label",
        "accountId",
        "sourceKind",
        "assignedUid",
        "relativePath",
        "remotePrefix",
        "ignoreRules",
        "mode",
        "deleteLimit",
        "ignoreRules",
        "enabled",
        "ignoreRules",
    ];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && object
            .get("accountId")
            .and_then(|v| v.as_str())
            .is_some_and(valid_account_ref)
        && matches!(
            object.get("sourceKind").and_then(|v| v.as_str()),
            Some("shared-data" | "user-home")
        )
}
fn valid_sync_batch_payload(value:&str)->bool {
    if value.len()>64*1024{return false;}
    let Ok(serde_json::Value::Array(items))=serde_json::from_str(value) else{return false;};
    !items.is_empty()&&items.len()<=64&&items.iter().all(|item|serde_json::to_string(item).is_ok_and(|raw|valid_sync_payload(&raw)))
}
fn valid_home_sync_payload(value: &str) -> bool {
    if value.len() > 2048 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = [
        "accountId",
        "assignedUid",
        "classes",
        "enabled",
        "remotePrefix",
        "ignoreRules",
        "deleteLimit",
    ];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && object
            .get("accountId")
            .and_then(|v| v.as_str())
            .is_some_and(valid_account_ref)
        && object
            .get("assignedUid")
            .and_then(|v| v.as_u64())
            .is_some_and(|uid| uid > 0 && uid <= i32::MAX as u64)
}
/// A backup recovery passphrase on its way to Root1 (CRYPT-03): 12-1024 characters, one line.
fn valid_recovery_passphrase(value: &str) -> bool {
    (12..=1024).contains(&value.len()) && !value.contains(['\0', '\r', '\n'])
}
fn valid_backup_recovery_key_payload(value: &str) -> bool {
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    object.len() == 1
        && object
            .get("recoveryPassphrase")
            .and_then(|v| v.as_str())
            .is_some_and(valid_recovery_passphrase)
}
fn valid_backup_payload(value: &str) -> bool {
    if value.len() > 8192 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = [
        "label",
        "accountId",
        "sources",
        "schedule",
        "retention",
        "requireExternalPower",
        "allowMetered",
        "enabled",
        "remotePrefix",
        "ignoreRules",
        // CRYPT-03: attach an existing repository with its recovery passphrase
        // (Root1 BackupCreate attachRepositoryId + recoveryPassphrase, backup-03).
        "attachRepositoryId",
        "recoveryPassphrase",
    ];
    let attach_id = object.get("attachRepositoryId");
    let passphrase = object.get("recoveryPassphrase");
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && attach_id.is_some() == passphrase.is_some()
        && attach_id.map_or(true, |v| v.as_str().is_some_and(valid_job_id))
        && passphrase.map_or(true, |v| v.as_str().is_some_and(valid_recovery_passphrase))
        && object
            .get("accountId")
            .and_then(|v| v.as_str())
            .is_some_and(valid_account_ref)
        && object
            .get("sources")
            .and_then(|v| v.as_array())
            .is_some_and(|sources| !sources.is_empty() && sources.len() <= 32)
}
fn valid_firewall_payload(value: &str) -> bool {
    if value.len() > 32 * 1024 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = ["enabled", "workloads", "supernet", "customRules"];
    object.keys().all(|key| allowed.contains(&key.as_str()))
}
fn valid_machines_network_payload(value: &str) -> bool {
    if value.len() > 32 * 1024 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = ["network", "acl", "site", "extraDeny", "turnPorts", "dnsUpstreams"];
    object.keys().all(|key| allowed.contains(&key.as_str()))
        && object.get("network").and_then(|v| v.as_str()).is_some_and(|n| {
            (1..=15).contains(&n.len())
                && n.starts_with(|c: char| c.is_ascii_lowercase())
                && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
        && object.get("site").is_some_and(|v| v.is_object())
}
fn valid_security_payload(value: &str) -> bool {
    if value.len() > 4096 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    let allowed = ["enabled", "downloads", "removable", "cloudSync", "appCenter", "backupRestores"];
    object.keys().all(|key| allowed.contains(&key.as_str()))
}
/// An action on a plugged-in disk and its volume, "sdb1:57" (`tidy` names no volume).
fn valid_removable_media(action: &str, volume: &str) -> bool {
    if action == "tidy" {
        return volume == "-";
    }
    matches!(action, "mount" | "unmount" | "eject")
        && volume.split_once(':').is_some_and(|(name, sequence)| {
            (2..=32).contains(&name.len())
                && name.starts_with(|c: char| c.is_ascii_lowercase())
                && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                && (1..=19).contains(&sequence.len())
                && !sequence.starts_with('0')
                && sequence.bytes().all(|b| b.is_ascii_digit())
        })
}

fn valid_disk_payload(value: &str) -> bool {
    if value.len() > 4096 {
        return false;
    }
    let Ok(serde_json::Value::Object(object)) = serde_json::from_str(value) else {
        return false;
    };
    !object.keys().any(|key| {
        matches!(
            key.as_str(),
            "path" | "command" | "arguments" | "mountpoint"
        )
    })
}

/// The Assistant's privileged command. argv only (a JSON array of
/// strings, never a shell string); Root1 re-validates everything and applies the
/// hard exclusions and polkit check itself.
const AGENT_RUN_MAX_ARGS: usize = 64;
const AGENT_RUN_MAX_ARG_BYTES: usize = 4096;
const AGENT_RUN_MAX_TIMEOUT_SECS: u64 = 6 * 3600;
const AGENT_SCRIPT_MAX_BYTES: usize = 32768;

fn safe_absolute_path(value: &str) -> bool {
    value.starts_with('/')
        && value.len() <= 1024
        && !value.contains('\0')
        && !value.split('/').any(|part| part == "..")
}

fn parse_agent_argv(value: &str) -> Option<Vec<String>> {
    let argv: Vec<String> = serde_json::from_str(value).ok()?;
    if argv.is_empty() || argv.len() > AGENT_RUN_MAX_ARGS {
        return None;
    }
    if argv
        .iter()
        .any(|arg| arg.is_empty() || arg.len() > AGENT_RUN_MAX_ARG_BYTES || arg.contains('\0'))
    {
        return None;
    }
    let program = &argv[0];
    let program_ok = program
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-' | b'/'))
        && !program.split('/').any(|part| part == "..")
        && (!program.contains('/') || program.starts_with('/'));
    program_ok.then_some(argv)
}

/// One root job for the Assistant's terminal -- argv or an approved script
/// (pinned by SHA-256), the caller's own /dev/pts/N, a working directory and a time limit.
/// Root1 checks all of it again (and the pty's owner); this only refuses malformed requests.
fn valid_agent_terminal_payload(value: &str) -> bool {
    let Ok(serde_json::Value::Object(o)) = serde_json::from_str::<serde_json::Value>(value) else {
        return false;
    };
    let known = ["id", "cwd", "timeout", "tty", "argv", "script", "sha256"];
    if o.keys().any(|k| !known.contains(&k.as_str())) {
        return false;
    }
    let text = |k: &str| o.get(k).and_then(|v| v.as_str());
    let id_ok = text("id").is_some_and(|id| (16..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    let tty_ok = text("tty").and_then(|t| t.strip_prefix("/dev/pts/")).is_some_and(|n| !n.is_empty() && n.len() <= 6 && n.bytes().all(|b| b.is_ascii_digit()));
    let cwd_ok = text("cwd").is_some_and(safe_absolute_path);
    let timeout_ok = o.get("timeout").and_then(|v| v.as_u64()).is_some_and(|t| (1..=AGENT_RUN_MAX_TIMEOUT_SECS).contains(&t));
    let what_ok = match (o.get("argv"), text("script")) {
        (Some(argv), None) => !o.contains_key("sha256") && parse_agent_argv(&argv.to_string()).is_some(),
        (None, Some(script)) => !script.trim().is_empty() && script.len() <= AGENT_SCRIPT_MAX_BYTES && !script.contains('\0')
            && text("sha256").is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))),
        _ => false,
    };
    id_ok && tty_ok && cwd_ok && timeout_ok && what_ok
}

/// Why a request ended without a result. `code` is the last part of the D-Bus error's name: the text never holds it.
#[derive(Debug)]
struct Refusal { text: String, code: Option<String> }

impl From<String> for Refusal { fn from(text: String) -> Self { Refusal { text, code: None } } }
impl From<&str> for Refusal { fn from(text: &str) -> Self { text.to_string().into() } }
impl From<dbus::Error> for Refusal {
    fn from(e: dbus::Error) -> Self {
        Refusal { code: e.name().and_then(|name| name.rsplit('.').next()).map(str::to_string), text: e.to_string() }
    }
}
impl From<Refusal> for Response {
    fn from(why: Refusal) -> Self { Response { code: why.code, ..Response::failed(why.text) } }
}

fn call_root(args: &[String]) -> Result<String, Refusal> {
    let command = args.first().map(String::as_str).ok_or("missing command")?;
    let id = args.get(1).map(String::as_str).unwrap_or("");
    let connection = Connection::new_system().map_err(|e| e.to_string())?;
    let proxy = connection.with_proxy(ROOT_BUS, ROOT_PATH, Duration::from_secs(31 * 60));
    let result: (String,) = match command {
        "android-box" if android_lease(args) => {
            proxy.method_call(ROOT_IFACE, "AndroidBox", (id, args[2].as_str(), args[3].as_str()))
        }
        "install" if valid_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "Install", (id,))
        }
        "update" if valid_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "Update", (id,))
        }
        "uninstall" if valid_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "Uninstall", (id,))
        }
        "enable" if valid_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "SetEnabled", (id, true))
        }
        "disable" if valid_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "SetEnabled", (id, false))
        }
        "start" | "stop" if valid_id(id) && args.len() == 2 => proxy.method_call(ROOT_IFACE, "Control", (id, command)),
        "reset" if valid_id(id) && args.len() == 2 => proxy.method_call(ROOT_IFACE, "Reset", (id,)),
        "job-cancel" if valid_job_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "JobCancel", (id,))
        }
        // local-ai-engine-architecture.md §5 -- live-patched onto this machine (2026-09-13)
        // ahead of a full OS rebuild; the DownloadManager shipped without this agent
        // ever being updated to proxy it, a real gap this session's first genuine end-to-end
        // local-ai chat attempt surfaced.
        "download-create" if args.len() == 2 && valid_download_spec(id) => {
            proxy.method_call(ROOT_IFACE, "DownloadCreate", (id,))
        }
        "download-cancel" if valid_job_id(id) && args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "DownloadCancel", (id,))
        }
        "shared-asset-add" if args.len() == 2 && valid_shared_file(id, "sha256") => {
            proxy.method_call(ROOT_IFACE, "SharedAssetAdd", (id,))
        }
        "shared-model-add" if args.len() == 2 && valid_shared_file(id, "name") => {
            proxy.method_call(ROOT_IFACE, "SharedModelAdd", (id,))
        }
        "shared-model-remove" if args.len() == 2 && id.len() <= 128 => {
            proxy.method_call(ROOT_IFACE, "SharedModelRemove", (id,))
        }
        "app-image-content" if args.len() == 2 && valid_content_payload(id) => {
            proxy.method_call(ROOT_IFACE, "AppImageContent", (id,))
        }
        "app-image-mount" if args.len() == 2 && valid_app_image_payload(id, true) => {
            proxy.method_call(ROOT_IFACE, "MountAppImage", (id,))
        }
        "app-image-unmount" if args.len() == 2 && valid_app_image_payload(id, false) => {
            proxy.method_call(ROOT_IFACE, "UnmountAppImage", (id,))
        }
        "storage-account-add" if args.len() == 2 && valid_storage_payload(id) => {
            proxy.method_call(ROOT_IFACE, "StorageAccountAdd", (id,))
        }
        "storage-account-import" if args.len() == 2 && valid_account_ref(id) => {
            proxy.method_call(ROOT_IFACE, "StorageAccountImportStaged", (id,))
        }
        "storage-account-validate" if args.len() == 2 && valid_account_ref(id) => {
            proxy.method_call(ROOT_IFACE, "StorageAccountValidate", (id,))
        }
        "storage-account-revoke" if args.len() == 2 && valid_account_ref(id) => {
            proxy.method_call(ROOT_IFACE, "StorageAccountRevoke", (id,))
        }
        "storage-account-sync-state" if args.len() == 2 && valid_account_state_payload(id) => {
            proxy.method_call(ROOT_IFACE, "StorageAccountSyncState", (id,))
        }
        "storage-drive-create" if args.len() == 2 && valid_drive_payload(id) => {
            proxy.method_call(ROOT_IFACE, "StorageDriveCreate", (id,))
        }
        "storage-drive-enable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "StorageDriveSetEnabled", (id, true))
        }
        "storage-drive-disable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "StorageDriveSetEnabled", (id, false))
        }
        "storage-drive-assign" if args.len()==3 && valid_job_id(id) && valid_drive_assignment_payload(&args[2]) => {
            proxy.method_call(ROOT_IFACE,"StorageDriveSetAssignments",(id,args[2].as_str()))
        }
        "storage-drive-remove" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "StorageDriveRemove", (id,))
        }
        "storage-drive-remove-anyway" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "StorageDriveRemoveAnyway", (id,))
        }
        "sync-policy-create" if args.len() == 2 && valid_sync_payload(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicyCreate", (id,))
        }
        "sync-policy-create-batch" if args.len()==2 && valid_sync_batch_payload(id) => proxy.method_call(ROOT_IFACE,"SyncPolicyCreateBatch",(id,)),
        "sync-policy-initialize" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicyInitialize", (id,))
        }
        "sync-policy-run" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicyRun", (id,))
        }
        "sync-policy-enable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicySetEnabled", (id, true))
        }
        "sync-policy-disable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicySetEnabled", (id, false))
        }
        "sync-policy-remove" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SyncPolicyRemove", (id,))
        }
        "home-sync-create" if args.len() == 2 && valid_home_sync_payload(id) => {
            proxy.method_call(ROOT_IFACE, "HomeSyncCreate", (id,))
        }
        "home-sync-initialize" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "HomeSyncInitialize", (id,))
        }
        "home-sync-run" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "HomeSyncRun", (id,))
        }
        "home-sync-enable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "HomeSyncSetEnabled", (id, true))
        }
        "home-sync-disable" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "HomeSyncSetEnabled", (id, false))
        }
        "backup-create" if args.len() == 2 && valid_backup_payload(id) => {
            proxy.method_call(ROOT_IFACE, "BackupCreate", (id,))
        }
        "backup-add-recovery-key"
            if args.len() == 3 && valid_job_id(id) && valid_backup_recovery_key_payload(&args[2]) =>
        {
            proxy.method_call(ROOT_IFACE, "BackupAddRecoveryKey", (id, args[2].as_str()))
        }
        "backup-initialize" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupInitialize", (id,))
        }
        "backup-run" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupRun", (id,))
        }
        "backup-enable" if args.len()==2 && valid_job_id(id) => proxy.method_call(ROOT_IFACE,"BackupSetEnabled",(id,true)),
        "backup-disable" if args.len()==2 && valid_job_id(id) => proxy.method_call(ROOT_IFACE,"BackupSetEnabled",(id,false)),
        "backup-remove" if args.len()==2 && valid_job_id(id) => proxy.method_call(ROOT_IFACE,"BackupRemove",(id,)),
        "backup-refresh-snapshots" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupRefreshSnapshots", (id,))
        }
        "backup-maintain" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupMaintain", (id,))
        }
        "backup-check" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupCheck", (id,))
        }
        "backup-restore-stage"
            if args.len() == 3
                && valid_job_id(id)
                && args.get(2).is_some_and(|value| {
                    value.len() == 64
                        && value
                            .chars()
                            .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
                }) =>
        {
            proxy.method_call(ROOT_IFACE, "BackupRestoreStage", (id, args[2].as_str()))
        }
        "backup-restore-release"
            if args.len() == 3
                && valid_job_id(id)
                && matches!(args[2].as_str(), "folder" | "replace") =>
        {
            proxy.method_call(ROOT_IFACE, "BackupRestoreRelease", (id, args[2].as_str()))
        }
        "backup-browse-open" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupBrowseOpen", (id,))
        }
        "backup-browse-close" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "BackupBrowseClose", (id,))
        }
        "interaction-respond"
            if args.len() == 4
                && valid_job_id(id)
                && args[2].parse::<u32>().is_ok()
                && matches!(
                    args[3].as_str(),
                    "quarantine"
                        | "delete"
                        | "keep-blocked"
                        | "ignore-once"
                        | "cancel"
                        | "confirm"
                        | "retry"
                        | "reauthenticate"
                ) =>
        {
            proxy.method_call(
                ROOT_IFACE,
                "InteractionRespond",
                (id, args[2].parse::<u32>().unwrap(), args[3].as_str()),
            )
        }
        "security-scan-restore" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SecurityScanRestore", (id,))
        }
        "security-config-set" if args.len() == 2 && valid_security_payload(id) => {
            proxy.method_call(ROOT_IFACE, "SecurityConfigSet", (id,))
        }
        "security-event-delete" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SecurityEventDelete", (id,))
        }
        "security-event-release" if args.len() == 2 && valid_job_id(id) => {
            proxy.method_call(ROOT_IFACE, "SecurityEventRelease", (id,))
        }
        "security-signatures-refresh" if args.len() == 1 => {
            proxy.method_call(ROOT_IFACE, "SecuritySignaturesRefresh", ())
        }
        "firewall-configure" if args.len() == 2 && valid_firewall_payload(id) => {
            proxy.method_call(ROOT_IFACE, "FirewallConfigure", (id,))
        }
        "firewall-apply" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "FirewallApply", ()),
        // Isolated-egress networks: administrator window; Root1's authorization table checks it again.
        "machines-network-isolate" if args.len() == 2 && valid_machines_network_payload(id) => {
            proxy.method_call(ROOT_IFACE, "MachinesNetworkIsolate", (id,))
        }
        "remote-login-set" if args.len() == 2 && matches!(id, "on" | "off") => {
            proxy.method_call(ROOT_IFACE, "RemoteLoginSet", (id == "on",))
        }
        "printer-discover" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "PrinterDiscover", ()),
        // An administrator's; Root1 checks each field.
        "printer-manage" if args.len() == 2 && id.len() <= 4096 => {
            proxy.method_call(ROOT_IFACE, "PrinterManage", (id,))
        }
        "sign-in-scale-set" if args.len() == 2 && valid_sign_in_scale(id) => {
            proxy.method_call(ROOT_IFACE, "SignInScaleSet", (id,))
        }
        "login-screen-set" if args.len() == 2 && valid_login_screen(id) => {
            proxy.method_call(ROOT_IFACE, "LoginScreenSet", (id,))
        }
        "login-screen-picture-set" if args.len() == 2 && id.starts_with('/') => {
            proxy.method_call(ROOT_IFACE, "LoginScreenPictureSet", (sealed_picture(id)?,))
        }
        "sign-in-photo-set" if args.len() == 2 && id.starts_with('/') => {
            proxy.method_call(ROOT_IFACE, "SignInPhotoSet", (sealed_picture(id)?,))
        }
        "sign-in-photo-remove" if args.len() == 1 || (args.len() == 2 && valid_uid(id)) => {
            proxy.method_call(ROOT_IFACE, "SignInPhotoRemove", (id,))
        }
        "monitor-brightness" if args.len() == 2 && valid_monitor_brightness(id) => {
            proxy.method_call(ROOT_IFACE, "MonitorBrightness", (id,))
        }
        // Turning the mesh on/off and leaving it are administrator actions (never
        // user-first); Root1's authorization table checks org.appmage.mesh.manage and the window again.
        "mesh-set-enabled" if args.len() == 2 && matches!(id, "on" | "off") => {
            proxy.method_call(ROOT_IFACE, "MeshSetEnabled", (id == "on",))
        }
        "mesh-leave" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "MeshLeave", ()),
        // Machine-level account changes and machine-wide portal/update policy: never user-first,
        // so they need the administrator window; Root1's authorization table checks it again.
        "machine-account-authorize" if args.len() == 1 => {
            proxy.method_call(ROOT_IFACE, "MachineAccountAuthorize", ())
        }
        "remote-agent-enroll" if args.len() == 3 && valid_agent_enrollment(id, &args[2]) => {
            proxy.method_call(ROOT_IFACE, "RemoteAgentEnroll", (id, args[2].as_str()))
        }
        "remote-agent-enroll-install" if args.len() == 3 && valid_agent_enrollment(id, &args[2]) => {
            proxy.method_call(ROOT_IFACE, "RemoteAgentEnrollInstall", (id, args[2].as_str()))
        }
        "remote-agent-clear" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "RemoteAgentClear", ()),
        // This computer's recovery key and automatic unlock (disk-encryption-and-home-storage.md
        // §5.8) need their own one-time approval (run_allowed; Root1 checks
        // and spends its copy too); home folder limits (§5.7) need the administrator window.
        // A shown or new key is only passed back to the session server, never logged here.
        "disk-recovery-key-show" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "DiskRecoveryKeyShow", ()),
        "disk-recovery-key-rotate" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "DiskRecoveryKeyRotate", ()),
        "disk-tpm-reseal" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "DiskTpmReseal", ()),
        "user-home-limit" if args.len() == 3 && valid_account_name(id) && valid_home_limit_payload(&args[2]) => {
            proxy.method_call(ROOT_IFACE, "UsersSetHomeLimit", (id, args[2].as_str()))
        }
        "system-portal-set" if args.len() == 2 && valid_portal_url(id) => {
            proxy.method_call(ROOT_IFACE, "SetPortalUrl", (id,))
        }
        // The system everyone here uses: administrator window (org.appmage.system.update.apply). Restarting
        // into a prepared update is also open to the person who is alone at this computer: Root1 decides.
        "system-update-start" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "StartUpdate", ()),
        "system-update-cancel" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "CancelUpdate", ()),
        "system-update-apply" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "ApplyPendingUpdate", ()),
        "system-update-set-preferences" if args.len() == 2 && valid_update_preferences(id) => {
            proxy.method_call(ROOT_IFACE, "SetUpdatePreferences", (id,))
        }
        // This computer's clock by hand (clock.py): administrator window, checked by Root1 again.
        "clock-set" if args.len() == 2 && valid_clock(id) => {
            proxy.method_call(ROOT_IFACE, "SetClock", (id.parse::<i64>().unwrap(),))
        }
        // Automatic network time (clock.py): administrator window, checked by Root1 again.
        "automatic-time-set" if args.len() == 2 && matches!(id, "on" | "off") => {
            proxy.method_call(ROOT_IFACE, "SetAutomaticTime", (id == "on",))
        }
        "power-mode-set" if args.len() == 2 && valid_power_mode(id) => {
            proxy.method_call(ROOT_IFACE, "SetPowerMode", (id,))
        }
        // The Assistant's device-wide policy (ai_policy.py; user-home-persistence.md section 1b):
        // administrator only, Root1's authorization table checks the window again.
        "ai-device-policy-set" if args.len() == 3 && valid_ai_device_policy(id, &args[2]) => {
            proxy.method_call(ROOT_IFACE, "SetAiDevicePolicy", (id, args[2].as_str()))
        }
        // Every account's cache size (read-only), and an idle
        // account's whole cache cleared, administrator window; Root1's authorization table checks
        // org.appmage.disk.manage again and refuses an account that is signed in.
        "cache-accounts" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "CacheAccounts", ()),
        "cache-clear" if args.len() == 2 && valid_cache_uid(id) => {
            proxy.method_call(ROOT_IFACE, "CacheClear", (id.parse::<u32>().unwrap(),))
        }
        // Data kept when an account was deleted (user-home-persistence.md, "When an account is
        // deleted"): the list, and erasing one entry with the administrator window, which Root1
        // checks again.
        "removed-accounts" if args.len() == 1 => proxy.method_call(ROOT_IFACE, "RemovedAccountsList", ()),
        "removed-account-erase" if args.len() == 2 && valid_removed_account(id) => {
            proxy.method_call(ROOT_IFACE, "RemovedAccountErase", (id,))
        }
        // A USB stick, card or external disk: "<kernel name>:<disk sequence number>" names exactly
        // the disk that is plugged in now. Root1 checks the rest (removable_media.py).
        "removable-media" if args.len() == 3 && valid_removable_media(id, &args[2]) => {
            proxy.method_call(ROOT_IFACE, "RemovableMedia", (id, args[2].as_str()))
        }
        "disk-format" if args.len() == 2 && valid_disk_payload(id) => {
            proxy.method_call(ROOT_IFACE, "DiskFormat", (id,))
        }
        "disk-btrfs" if args.len() == 2 && valid_disk_payload(id) => {
            proxy.method_call(ROOT_IFACE, "DiskBtrfs", (id,))
        }
        "kill-process" if args.len() == 3 => {
            let pid = id.parse::<i32>().map_err(|_| "invalid process id")?;
            let signal = args[2].parse::<i32>().map_err(|_| "invalid signal")?;
            proxy.method_call(ROOT_IFACE, "KillProcess", (pid, signal))
        }
        "kill-process-verified" if args.len() == 4 => {
            let pid = id.parse::<i32>().map_err(|_| "invalid process id")?;
            let signal = args[2].parse::<i32>().map_err(|_| "invalid signal")?;
            let identity = args[3].as_str();
            let parts: Vec<&str> = identity.split(':').collect();
            if pid <= 1 || ![1, 2, 9, 15, 18, 19].contains(&signal)
                || parts.len() != 2 || parts[0] != id || parts[1].is_empty()
                || identity.len() > 64 || !parts[1].bytes().all(|b| b.is_ascii_digit()) {
                return Err("invalid process identity/action".into());
            }
            proxy.method_call(ROOT_IFACE, "KillProcessVerified", (pid, signal, identity))
        }
        "user-manage" if args.len() == 4 && valid_account_name(&args[2]) => proxy.method_call(
            ROOT_IFACE,
            "UserManage",
            (args[1].as_str(), args[2].as_str(), args[3].as_str()),
        ),
        "group-manage" if args.len() == 3 && valid_account_name(&args[2]) => proxy.method_call(
            ROOT_IFACE,
            "GroupManage",
            (args[1].as_str(), args[2].as_str()),
        ),
        "network-config" if args.len() == 3 && args[1].len() <= 32 => proxy.method_call(
            ROOT_IFACE,
            "NetworkConfigure",
            (args[1].as_str(), args[2].as_str()),
        ),
        "agent-terminal" if args.len() == 2 => {
            if !valid_agent_terminal_payload(id) {
                return Err("invalid Assistant root job".into());
            }
            proxy.method_call(ROOT_IFACE, "RunAgentTerminal", (id,))
        }
        "agent-terminal-signal"
            if args.len() == 3
                && (16..=32).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && matches!(args[2].as_str(), "INT" | "TERM" | "KILL") =>
        {
            proxy.method_call(ROOT_IFACE, "SignalAgentTerminal", (id, args[2].as_str()))
        }
        "autologin-config" if args.len() == 2 => {
            proxy.method_call(ROOT_IFACE, "ConfigureAutologin", (args[1].as_str(),))
        }
        _ => {
            return Err(format!(
                "unsupported privileged operation: {command} (argc={})",
                args.len()
            )
            .into())
        }

    }
    .map_err(Refusal::from)?;
    serde_json::from_str::<serde_json::Value>(&result.0)
        .map_err(|e| format!("root service returned invalid JSON: {e}"))?;
    Ok(result.0)
}

fn respond(mut stream: UnixStream, response: Response) {
    if let Ok(mut payload) = serde_json::to_vec(&response) {
        payload.push(b'\n');
        let _ = stream.write_all(&payload);
    }
}

// Only the authenticated session server receives bytes. No descriptor,
// filesystem path or device inventory crosses the session socket.
fn read_app_image(mut stream: UnixStream, payload: &str) -> Result<(), Box<dyn std::error::Error>> {
    if !valid_content_payload(payload) { return Err("invalid update source".into()); }
    let connection = Connection::new_system()?;
    let proxy = connection.with_proxy(ROOT_BUS, ROOT_PATH, Duration::from_secs(30));
    let (fd,): (dbus::arg::OwnedFd,) = proxy.method_call(ROOT_IFACE, "OpenAppImageForUpdate", (payload,))?;
    let mut file = fs::File::from(fd);
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    stream.write_all(&[1])?;
    std::io::copy(&mut file, &mut stream)?;
    Ok(())
}

type OneTimeGrants = std::sync::Mutex<std::collections::HashMap<String, u64>>;

fn handle(stream: UnixStream, grant: &std::sync::Mutex<u64>, one_time: &OneTimeGrants) {
    if let Err(error) = caller_is_session_server(&stream) {
        return respond(
            stream,
            Response::failed(error),
        );
    }
    let request = {
        let mut line = String::new();
        let mut reader = BufReader::new(stream.try_clone().expect("clone session-agent socket"));
        match reader.by_ref().take(MAX_REQUEST_BYTES).read_line(&mut line) {
            Ok(0) => return,
            Ok(_) => serde_json::from_str::<Request>(&line),
            Err(error) => {
                return respond(
                    stream,
                    Response::failed(error.to_string()),
                );
            }
        }
    };
    let response = match request {
        Ok(Request::ReadAppImage { payload }) => {
            // Failure closes the stream. The installer validates framing,
            // exact length and every chunk it reuses.
            let _ = read_app_image(stream, &payload);
            return;
        }
        Ok(Request::Authenticate { password, scopes, digests }) => {
            match authenticate(&password, &scopes, digests.as_deref()) {
                Ok(answer) => {
                    let (window, once) = opened(&answer);
                    let mut current = grant.lock().unwrap_or_else(|e| e.into_inner());
                    *current = (*current).max(window);
                    one_time.lock().unwrap_or_else(|e| e.into_inner()).extend(once);
                    Response::done(answer)
                }
                Err(refused) => refused,
            }
        }
        Ok(Request::Revoke { keep }) => {
            let window = keep.iter().filter(|(scope, _)| scope.as_str() != DISK_KEY_SCOPE).map(|(_, at)| *at).max().unwrap_or(0);
            let mut current = grant.lock().unwrap_or_else(|e| e.into_inner());
            *current = (*current).min(window);
            drop(current);
            one_time.lock().unwrap_or_else(|e| e.into_inner()).retain(|scope, _| keep.contains_key(scope));
            let _ = revoke_at_root(&keep);
            Response::done("null".into())
        }
        Ok(Request::Run { args })
            if run_allowed(&args, *grant.lock().unwrap_or_else(|e| e.into_inner()), one_time) =>
        {
            match call_root(&args) {
            Ok(result) => Response::done(result),
            Err(why) => why.into(),
            }
        }
        Ok(Request::Run { .. }) => Response::failed("administrator elevation is required"),
        // Without the parser's message: it can quote the request, which may hold a password.
        Err(_) => Response::failed("invalid request"),
    };
    respond(stream, response);
}

const DEVELOPMENT_MARKER: &str = "/usr/lib/appmage/development-mode";

/// Other programs of the same account cannot attach to the agent or read its memory: Root1 trusts it by
/// its identity. Development images keep debugging and core dumps.
fn make_undumpable(development_marker: &str) -> bool {
    !std::path::Path::new(development_marker).exists()
        && unsafe { nix::libc::prctl(nix::libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } == 0
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    make_undumpable(DEVELOPMENT_MARKER);
    let uid = unsafe { nix::libc::geteuid() };
    let runtime = std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| format!("/run/user/{uid}"));
    let socket = PathBuf::from(runtime).join("appmage/session-agent.sock");
    fs::create_dir_all(socket.parent().expect("session-agent socket parent"))?;
    let _ = fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
    // Each request on its own thread, so a long root operation (an install in the
    // Assistant's terminal, a disk format) never blocks every other privileged call.
    let grant = std::sync::Arc::new(std::sync::Mutex::new(0u64));
    let one_time: std::sync::Arc<OneTimeGrants> = std::sync::Arc::new(std::sync::Mutex::new(Default::default()));
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let grant = std::sync::Arc::clone(&grant);
                let one_time = std::sync::Arc::clone(&one_time);
                std::thread::spawn(move || handle(stream, &grant, &one_time));
            }
            Err(error) => eprintln!("appmage-session-agent: {error}"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod refusal_tests {
    use super::{Refusal, Response};

    #[test]
    fn the_name_of_roots_reason_goes_beside_its_text() {
        let said = dbus::Error::new_custom("org.appmage.Root1.Error.LastAdministrator", "Make another person an administrator first.");
        let answer: Response = Refusal::from(said).into();
        let json: serde_json::Value = serde_json::from_str(&serde_json::to_string(&answer).unwrap()).unwrap();
        assert_eq!(json["code"], "LastAdministrator");
        assert_eq!(json["error"], "Make another person an administrator first.");
        let own: Response = Refusal::from("invalid signal").into();
        assert!(!own.ok && own.code.is_none());
    }
}

#[cfg(test)]
mod caller_tests {
    use super::caller_allowed;
    const CG: &str = "0::/system.slice/system-user\\x2dsession\\x2dserver.slice/user-session-server@1000.service";

    #[test]
    fn only_the_session_servers_main_process_is_accepted() {
        assert!(caller_allowed(1000, 1000, CG, 4242, 4242).is_ok());
        // A Terminal tab or an unsandboxed Assistant command: same uid, same cgroup, another pid.
        let child = caller_allowed(1000, 1000, CG, 5555, 4242).unwrap_err();
        assert!(child.contains("main process"), "{child}");
        assert!(caller_allowed(1001, 1000, CG, 4242, 4242).is_err());
        assert!(caller_allowed(1000, 1000, "0::/user.slice/app.slice/x.scope", 4242, 4242).is_err());
        assert!(caller_allowed(1000, 1000, CG, 4242, 0).is_err(), "no main process: refuse");
    }
}

#[cfg(test)]
mod tests {
    use super::{
        authenticate, opened, Request, DISK_KEY_SCOPE, MAX_PASSWORD_BYTES,
        parse_agent_argv, safe_absolute_path, valid_agent_terminal_payload, valid_app_image_payload, valid_account_name, valid_account_ref, valid_backup_payload, valid_drive_payload,
        valid_firewall_payload, valid_home_sync_payload, valid_id, valid_job_id, valid_machines_network_payload,
        valid_storage_payload, valid_sync_payload, valid_agent_enrollment, valid_portal_url,
        valid_update_preferences, valid_ai_device_policy, valid_clock, is_user_first_operation,
        valid_backup_recovery_key_payload, valid_home_limit_payload, valid_cache_uid, valid_removed_account,
    };

    #[test]
    fn cache_verbs_read_freely_but_clear_only_a_typed_uid_with_the_window() {
        assert!(is_user_first_operation(&["cache-accounts".to_string()]), "sizes need no window");
        assert!(is_user_first_operation(&["system-update-apply".to_string()]), "Root1 looks who is signed in");
        assert!(!is_user_first_operation(&["cache-clear".to_string(), "1001".to_string()]), "clearing needs the window");
        assert!(valid_cache_uid("1001") && valid_cache_uid("59999"));
        assert!(valid_cache_uid("60001") && valid_cache_uid("60513"), "accounts homed numbers itself");
        for bad in ["0", "999", "60000", "60514", "65534", "-1", "1001 ", "1e3", "", "100000", "1001;rm"] {
            assert!(!valid_cache_uid(bad), "{bad:?}");
        }
    }

    #[test]
    fn removed_accounts_are_listed_freely_but_erased_only_by_a_typed_name_with_the_window() {
        assert!(is_user_first_operation(&["removed-accounts".to_string()]));
        let hex = "0123456789abcdef0123456789abcdef";
        let name = format!("{hex}-{hex}");
        assert!(!is_user_first_operation(&["removed-account-erase".to_string(), name.clone()]));
        assert!(valid_removed_account(&name) && valid_removed_account(&format!("leftover-{hex}")));
        for bad in [String::new(), hex.to_string(), format!("../{name}"), format!("{name}/x"), name.to_uppercase(),
            format!("{name}-{hex}"), format!("leftover-{}", &hex[1..]), format!("other-{hex}"), format!("{name}\n")] {
            assert!(!valid_removed_account(&bad), "{bad:?}");
        }
    }

    #[test]
    fn machine_account_and_admin_policy_verbs_are_typed_and_never_user_first() {
        assert!(valid_agent_enrollment(r#"{"machineId":"m1","subscriptionId":"s","agentManagerUrl":"https://x"}"#, "tok"));
        assert!(!valid_agent_enrollment(r#"{"machineId":"m1","command":"rm -rf /"}"#, "tok"), "unknown keys refused");
        // Exactly what OSSupernet.attachWithEnrollment sends (2026-12-07 joins failed without it).
        assert!(valid_agent_enrollment(
            r#"{"machineId":"m1","subscriptionId":"s","agentManagerUrl":"https://agent-dev.appmage.online","portalUrl":"https://osportal-dev.appmage.online","enrolledAt":"2026-12-07T00:00:00Z","accountName":null}"#,
            "tok"
        ));
        // P4-AC2: the baseline VPN's enrolment keys are gone from the allowlist.
        assert!(!valid_agent_enrollment(r#"{"machineId":"m1","supernetManagementUrl":"https://vpn.example"}"#, "tok"));
        assert!(!valid_agent_enrollment(r#"{"machineId":"m1","supernetConfigured":true}"#, "tok"));
        assert!(valid_agent_enrollment(r#"{"machineId":"m1","accountName":"Home"}"#, "tok"));
        assert!(!valid_agent_enrollment(r#"{"machineId":"m1","accountName":{"x":1}}"#, "tok"), "accountName is text or null");
        assert!(!valid_agent_enrollment(r#"{"subscriptionId":"s"}"#, "tok"), "a machine id is required");
        assert!(!valid_agent_enrollment(r#"{"machineId":"m1"}"#, " "), "a token is required");
        assert!(valid_portal_url("") && valid_portal_url("https://os.example.org"));
        assert!(!valid_portal_url("file:///etc/passwd") && !valid_portal_url("https://a b"));
        assert!(valid_update_preferences(r#"{"checkAutomatically":true}"#) && !valid_update_preferences("[1]"));
        assert!(valid_ai_device_policy("settings", r#"{"enabled":true}"#) && valid_ai_device_policy("permission-policy", "{}"));
        assert!(!valid_ai_device_policy("tts-cache", "{}") && !valid_ai_device_policy("settings", "[1]"));
        assert!(valid_clock("1798034700000") && !valid_clock("0") && !valid_clock("9999999999999") && !valid_clock("now"));
        for verb in ["clock-set", "automatic-time-set", "machine-account-authorize", "remote-agent-enroll", "remote-agent-clear", "system-portal-set", "system-update-set-preferences", "system-update-start", "system-update-cancel", "start", "stop", "ai-device-policy-set", "mesh-set-enabled", "mesh-leave",
                     "disk-recovery-key-show", "disk-recovery-key-rotate", "disk-tpm-reseal", "user-home-limit"] {
            assert!(!is_user_first_operation(&[verb.to_string()]), "{verb} must need the administrator window");
        }
    }

    #[test]
    fn the_power_mode_needs_no_window_and_takes_only_the_three_modes() {
        assert!(is_user_first_operation(&["power-mode-set".to_string()]));
        for mode in ["performance", "balanced", "power-saver"] {
            assert!(super::valid_power_mode(mode));
        }
        for bad in ["", "turbo", "Balanced", "balanced ", "1"] {
            assert!(!super::valid_power_mode(bad), "{bad}");
        }
    }

    #[test]
    fn the_install_join_verb_runs_without_the_window_and_the_admin_join_never_does() {
        use super::{run_allowed, now_ms};
        let grants = std::sync::Mutex::new(std::collections::HashMap::new());
        let install = vec!["remote-agent-enroll-install".to_string(), "{}".to_string(), "tok".to_string()];
        let admin = vec!["remote-agent-enroll".to_string(), "{}".to_string(), "tok".to_string()];
        // First login: no administrator window. Root1 gates the install verb on its approval.
        assert!(run_allowed(&install, 0, &grants));
        assert!(!run_allowed(&admin, 0, &grants), "an ordinary join still needs the window");
        assert!(run_allowed(&admin, now_ms() + 60_000, &grants));
    }

    #[test]
    fn an_approval_is_what_root_opened_and_never_the_callers_word() {
        for old in [r#"{"kind":"grant","expires_at":99999999999999}"#, r#"{"kind":"one-time-grant","scope":"disk.recovery-key","expires_at":1}"#] {
            assert!(serde_json::from_str::<Request>(old).is_err(), "{old}");
        }
        assert!(matches!(serde_json::from_str::<Request>(r#"{"kind":"revoke"}"#), Ok(Request::Revoke { keep }) if keep.is_empty()));
        let (window, once) = opened(r#"{"expiresAt":{"settings.system":50,"disk.manage":70,"disk.recovery-key":90}}"#);
        assert_eq!((window, once), (70, vec![(DISK_KEY_SCOPE.to_string(), 90)]));
        for nothing in [r#"{"expiresAt":{}}"#, "{}", "null", "not json"] {
            assert_eq!(opened(nothing), (0, vec![]), "{nothing}");
        }
    }

    #[test]
    fn a_password_that_cannot_be_one_never_reaches_root() {
        for password in [String::new(), "x".repeat(MAX_PASSWORD_BYTES + 1)] {
            let refused = authenticate(&password, &["settings.system".into()], None).unwrap_err();
            assert_eq!(refused.code.as_deref(), Some("BadSecret"));
            assert_eq!(refused.error.as_deref(), Some("Authentication failed."));
        }
    }

    #[test]
    fn recovery_key_verbs_need_their_own_one_time_approval_and_spend_it() {
        use super::{run_allowed, now_ms, DISK_KEY_SCOPE};
        let grants = std::sync::Mutex::new(std::collections::HashMap::new());
        let window = now_ms() + 60_000;
        for verb in ["disk-recovery-key-show", "disk-recovery-key-rotate", "disk-tpm-reseal"] {
            let args = vec![verb.to_string()];
            // The administrator window (also opened by the Assistant's run_privileged) is not enough.
            assert!(!run_allowed(&args, window, &grants), "{verb} ran on the administrator window");
            grants.lock().unwrap().insert(DISK_KEY_SCOPE.to_string(), now_ms() + 60_000);
            assert!(run_allowed(&args, 0, &grants), "{verb} with its approval");
            assert!(!run_allowed(&args, window, &grants), "{verb}: the approval is used once");
            grants.lock().unwrap().insert(DISK_KEY_SCOPE.to_string(), now_ms().saturating_sub(1));
            assert!(!run_allowed(&args, window, &grants), "{verb}: an expired approval");
        }
        // Other verbs keep the window rule and never spend the one-time approval.
        grants.lock().unwrap().insert(DISK_KEY_SCOPE.to_string(), now_ms() + 60_000);
        assert!(run_allowed(&["user-home-limit".to_string()], window, &grants));
        assert!(!run_allowed(&["user-home-limit".to_string()], 0, &grants));
        assert!(grants.lock().unwrap().contains_key(DISK_KEY_SCOPE));
    }

    #[test]
    fn home_limit_payload_is_a_size_or_null_only() {
        assert!(valid_home_limit_payload(r#"{"bytes":21474836480}"#));
        assert!(valid_home_limit_payload(r#"{"bytes":null}"#));
        assert!(!valid_home_limit_payload(r#"{"bytes":-1}"#));
        assert!(!valid_home_limit_payload(r#"{"bytes":"20G"}"#));
        assert!(!valid_home_limit_payload(r#"{"bytes":1,"user":"x"}"#));
        assert!(!valid_home_limit_payload("[1]"));
    }

    #[test]
    fn machines_network_isolate_is_typed_and_needs_the_administrator_window() {
        assert!(valid_machines_network_payload(r#"{"network":"appmage-trial","site":{"notApplicable":true}}"#));
        assert!(valid_machines_network_payload(r#"{"network":"t1","site":{"publicAddresses":["203.0.113.7"]},"turnPorts":["3478"]}"#));
        assert!(!valid_machines_network_payload(r#"{"network":"appmage-trial"}"#), "the site must be declared");
        assert!(!valid_machines_network_payload(r#"{"network":"Bad Name","site":{}}"#), "network names are typed");
        assert!(!valid_machines_network_payload(r#"{"network":"t1","site":{},"command":"x"}"#), "unknown keys refused");
        assert!(!is_user_first_operation(&["machines-network-isolate".to_string()]));
    }

    #[test]
    fn agent_run_takes_only_a_typed_argv() {
        assert_eq!(
            parse_agent_argv(r#"["pacman","-S","--noconfirm","htop"]"#),
            Some(vec!["pacman".into(), "-S".into(), "--noconfirm".into(), "htop".into()])
        );
        assert!(parse_agent_argv(r#"["/usr/bin/systemctl","restart","iwd"]"#).is_some());
        assert!(parse_agent_argv("pacman -S htop").is_none(), "a shell string is not an argv");
        assert!(parse_agent_argv("[]").is_none());
        assert!(parse_agent_argv(r#"["pac man"]"#).is_none());
        assert!(parse_agent_argv(r#"["../bin/sh"]"#).is_none());
        assert!(parse_agent_argv(r#"["bin/sh"]"#).is_none(), "relative paths are refused");
        assert!(parse_agent_argv(r#"["ls","a\u0000b"]"#).is_none());
        assert!(parse_agent_argv(r#"["ls",""]"#).is_none());
        assert!(parse_agent_argv(&format!("[{}]", vec!["\"x\""; 65].join(","))).is_none());
        assert!(safe_absolute_path("/home/me/Assistant"));
        assert!(!safe_absolute_path("relative"));
        assert!(!safe_absolute_path("/tmp/../etc"));
        let job = |extra: &str| format!(r#"{{"id":"0123456789abcdef","cwd":"/root","timeout":120,"tty":"/dev/pts/3",{extra}}}"#);
        assert!(valid_agent_terminal_payload(&job(r#""argv":["pacman","-S","htop"]"#)));
        let sha = "a".repeat(64);
        assert!(valid_agent_terminal_payload(&job(&format!(r#""script":"set -e\npacman -Syu\n","sha256":"{sha}""#))));
        assert!(!valid_agent_terminal_payload(&job(r#""script":"id\n""#)), "a script needs its approved hash");
        assert!(!valid_agent_terminal_payload(&job(&format!(r#""argv":["id"],"script":"id","sha256":"{sha}""#))), "argv or script, not both");
        assert!(!valid_agent_terminal_payload(&job(r#""argv":"pacman -S htop""#)), "a shell string is not an argv");
        assert!(!valid_agent_terminal_payload(&job(r#""argv":["id"],"user":"root""#)), "unknown fields are refused");
        assert!(!valid_agent_terminal_payload(&job(&format!(r#""script":"{}","sha256":"{sha}""#, "x".repeat(32769)))));
        for bad in [r#""tty":"/dev/tty1""#, r#""tty":"/dev/pts/3/../x""#, r#""id":"../etc""#, r#""cwd":"rel""#, r#""timeout":0"#, r#""timeout":21601"#] {
            let (key, value) = bad.split_once(':').unwrap();
            let mut v: serde_json::Value = serde_json::from_str(&job(r#""argv":["id"]"#)).unwrap();
            v[key.trim_matches('"')] = serde_json::from_str(value).unwrap();
            assert!(!valid_agent_terminal_payload(&v.to_string()), "{bad}");
        }
    }

    #[test]
    fn content_requires_exact_generation_and_no_caller_path() {
        let mut data = serde_json::json!({"operation":"publish", "id":"local.me.Water", "slot":1, "size":4096,
            "verityDigest":"a".repeat(64), "sha256":"b".repeat(64), "generation":"c".repeat(32)});
        for action in ["publish", "verify", "retire"] {
            data["operation"] = action.into();
            assert!(super::valid_content_payload(&data.to_string()));
        }
        for (key, bad) in [("uid", "1000"), ("path", "/tmp"), ("operation", "lookup"), ("generation", ""), ("size", "4096")] {
            let mut invalid = data.clone();
            invalid[key] = bad.into();
            assert!(!super::valid_content_payload(&invalid.to_string()));
        }
    }

    #[test]
    fn a_shared_file_is_a_path_and_a_name() {
        assert!(super::valid_shared_file(r#"{"path":"/home/me/x","sha256":"ab"}"#, "sha256"));
        for bad in [r#"{"path":"x","sha256":"ab"}"#, r#"{"path":"/x"}"#, r#"{"path":"/x","sha256":"ab","uid":"0"}"#, r#"{"path":"/x","name":"ab"}"#, "[]"] {
            assert!(!super::valid_shared_file(bad, "sha256"), "{bad}");
        }
        assert!(is_user_first_operation(&["shared-model-add".to_string()]));
        assert!(is_user_first_operation(&["job-cancel".to_string()]), "the person who adds a model can stop it");
    }

    #[test]
    fn desktop_content_is_distinct_from_mountable_images() {
        let mut data = serde_json::json!({"operation":"verify", "assetKind":"widget", "id":"clock",
            "slot":1, "size":4096, "verityDigest":"a".repeat(64), "sha256":"b".repeat(64), "generation":"c".repeat(32)});
        for kind in ["widget", "applet", "experience", "theme"] {
            data["assetKind"] = kind.into();
            assert!(super::valid_content_payload(&data.to_string()));
            assert!(!valid_app_image_payload(&data.to_string(), true));
        }
        data["id"] = "sky.dark".into();
        assert!(super::valid_content_payload(&data.to_string()));
        for (key, value) in [("assetKind", "widget"), ("assetKind", "app"), ("id", "../sky"), ("path", "/tmp"), ("uid", "1000")] {
            let mut bad = data.clone();
            bad[key] = value.into();
            assert!(!super::valid_content_payload(&bad.to_string()));
        }
        for (key, value) in [("slot", 2), ("size", 0), ("size", 262145)] {
            let mut bad = data.clone();
            bad[key] = value.into();
            assert!(!super::valid_content_payload(&bad.to_string()));
        }
    }

    #[test]
    fn app_image_requests_carry_no_path() {
        let sha = "a".repeat(64);
        assert!(valid_app_image_payload(&format!(r#"{{"id":"local.me.Water","slot":2,"verityDigest":"{sha}"}}"#), true));
        assert!(valid_app_image_payload(r#"{"id":"local.me.Water","slot":2}"#, false));
        assert!(!valid_app_image_payload(r#"{"id":"local.me.Water","slot":2}"#, true), "mount needs the signed digest");
        assert!(!valid_app_image_payload(r#"{"id":"local.me.Water","slot":2,"forget":true}"#, false), "no other fields");
        for bad in [
            format!(r#"{{"id":"../../etc","slot":1,"verityDigest":"{sha}"}}"#),
            format!(r#"{{"id":"local.me/../x.y","slot":1,"verityDigest":"{sha}"}}"#),
            format!(r#"{{"id":"org.appmage.Files","slot":1,"verityDigest":"{sha}"}}"#),
            format!(r#"{{"id":"local.me.Water","slot":0,"verityDigest":"{sha}"}}"#),
            format!(r#"{{"id":"local.me.Water","slot":"1","verityDigest":"{sha}"}}"#),
            format!(r#"{{"id":"local.me.Water","slot":1,"verityDigest":"{sha}","path":"/etc/shadow"}}"#),
            r#"{"id":"local.me.Water","slot":1,"verityDigest":"XYZ"}"#.to_string(),
        ] {
            assert!(!valid_app_image_payload(&bad, true), "{bad}");
        }
    }

    #[test]
    fn subsystem_ids_are_strictly_typed() {
        assert!(valid_id("windows"));
        assert!(valid_id("linux-apps"));
        assert!(!valid_id("../windows"));
        assert!(!valid_id("Windows"));
        assert!(!valid_id(""));
    }

    #[test]
    fn account_names_are_strictly_typed() {
        assert!(valid_account_name("alice"));
        assert!(valid_account_name("build-user_1"));
        assert!(!valid_account_name("../root"));
        assert!(!valid_account_name("Alice"));
        assert!(!valid_account_name(""));
        assert!(!valid_account_name(&"a".repeat(32)));
    }

    #[test]
    fn job_ids_are_canonical_lowercase_uuids() {
        assert!(valid_job_id("123e4567-e89b-12d3-a456-426614174000"));
        assert!(!valid_job_id("123E4567-E89B-12D3-A456-426614174000"));
        assert!(!valid_job_id("../../etc/passwd"));
        assert!(!valid_job_id("123e4567e89b12d3a456426614174000"));
    }

    #[test]
    fn storage_payloads_are_bounded_and_typed() {
        assert!(valid_storage_payload(
            r#"{"provider":"backblaze-b2","label":"B2"}"#
        ));
        assert!(!valid_storage_payload(
            r#"{"provider":"backblaze-b2","command":"sh"}"#
        ));
        assert!(!valid_storage_payload(r#"{"provider":"ftp"}"#));
    }

    #[test]
    fn drive_payloads_never_accept_paths_or_commands() {
        assert!(valid_drive_payload(
            r#"{"label":"Cloud","accountId":"123e4567-e89b-12d3-a456-426614174000","assignedUid":1000}"#
        ));
        assert!(!valid_drive_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","assignedUid":1000,"mountPath":"/etc"}"#
        ));
        assert!(!valid_drive_payload(
            r#"{"accountId":"../../etc/passwd","assignedUid":1000}"#
        ));
        // Online-account ids are opaque slugs, not UUIDs.
        assert!(valid_drive_payload(
            r#"{"label":"Cloud","accountId":"acc_backblaze-b2_mtggmy1x_yffu","assignedUids":[1000]}"#
        ));
        assert!(valid_account_ref("acc_backblaze-b2_mtggmy1x_yffu"));
        assert!(!valid_account_ref("acc/../etc"));
        assert!(!valid_account_ref(""));
    }

    #[test]
    fn sync_payloads_accept_only_brokered_roots() {
        assert!(valid_sync_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","sourceKind":"shared-data","relativePath":"projects"}"#
        ));
        assert!(!valid_sync_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","sourceKind":"arbitrary","path":"/etc"}"#
        ));
    }
    #[test]
    fn home_sync_payloads_are_uid_and_account_scoped() {
        assert!(valid_home_sync_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","assignedUid":1000,"classes":["documents"]}"#
        ));
        assert!(!valid_home_sync_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","assignedUid":1000,"path":"/home"}"#
        ));
        assert!(valid_backup_payload(
            r#"{"label":"Daily","accountId":"123e4567-e89b-12d3-a456-426614174000","sources":[{"classId":"machine-config"}]}"#
        ));
        assert!(!valid_backup_payload(
            r#"{"accountId":"123e4567-e89b-12d3-a456-426614174000","sources":[],"path":"/etc"}"#
        ));
    }
    #[test]
    fn crypt03_backup_attach_and_recovery_key_payloads() {
        let attach = r#"{"label":"Old","accountId":"123e4567-e89b-12d3-a456-426614174000","sources":[{"classId":"machine-config"}],"attachRepositoryId":"0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b","recoveryPassphrase":"cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv"}"#;
        assert!(valid_backup_payload(attach));
        // Both or neither; a one-line passphrase of 12+ characters; a UUID repository id.
        assert!(!valid_backup_payload(&attach.replace(r#","recoveryPassphrase":"cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv""#, "")));
        assert!(!valid_backup_payload(&attach.replace("0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b", "../x")));
        assert!(!valid_backup_payload(&attach.replace("cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv", "short")));
        assert!(valid_backup_recovery_key_payload(r#"{"recoveryPassphrase":"cbdefghi-jklnrtuv-cbdefghi"}"#));
        assert!(!valid_backup_recovery_key_payload(r#"{"recoveryPassphrase":"a
b-cdefghijklmn"}"#));
        assert!(!valid_backup_recovery_key_payload(r#"{"recoveryPassphrase":"cbdefghi-jklnrtuv-cbdefghi","x":1}"#));
        let add = |id: &str| vec!["backup-add-recovery-key".to_string(), id.to_string(), r#"{"recoveryPassphrase":"x"}"#.to_string()];
        assert!(is_user_first_operation(&add("0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b")));
        // The per-home "recover" and "grow" actions are gone (disk-encryption-and-home-storage.md
        // §10): neither is user-first, not even for the session's own account.
        for action in ["recover", "grow"] {
            let args = |user: &str| vec!["user-manage".to_string(), action.to_string(), user.to_string(), "{}".to_string()];
            if let Some(me) = super::get_session_username() {
                assert!(!is_user_first_operation(&args(&me)));
            }
            assert!(!is_user_first_operation(&args("meera")));
        }
    }
    #[test]
    fn firewall_payload_never_accepts_raw_rules_or_commands() {
        assert!(valid_firewall_payload(
            r#"{"enabled":true,"workloads":[],"supernet":{"shareLan":false}}"#
        ));
        assert!(!valid_firewall_payload(r#"{"rules":"flush ruleset"}"#));
        assert!(!valid_firewall_payload(r#"{"command":"nft"}"#));
    }
}

#[cfg(test)]
mod android_box_tests {
    use super::is_user_first_operation;

    #[test]
    fn android_box_folders_only_accept_bounded_relative_grants() {
        let grant = r#"{"id":"Projects/My App","mode":"ro","device":"123","inode":"456"}"#;
        let valid = format!("[{grant}]");
        assert!(super::android_folders(&valid));
        for name in ["/etc", "../home", ".ssh", "Desktop/test", "Docs/", "A//B", "a,b"] {
            assert!(!super::android_folders(&valid.replace("Projects/My App", name)));
        }
        assert!(!super::android_folders(&valid.replace("ro\"", "host\"")));
        assert!(!super::android_folders(&format!("[{grant},{grant}]")));
        assert!(!super::android_folders(&valid.replace("device", "uid")));
    }

    #[test]
    fn a_plugged_in_disk_needs_no_password_and_is_named_exactly() {
        use super::valid_removable_media;
        assert!(is_user_first_operation(&["removable-media".to_string()]));
        assert!(!is_user_first_operation(&["disk-format".to_string()]), "erasing a disk still asks");
        for action in ["mount", "unmount", "eject"] {
            assert!(valid_removable_media(action, "sdb1:57"));
            assert!(valid_removable_media(action, "mmcblk0p1:9"));
        }
        assert!(valid_removable_media("tidy", "-"));
        for (action, volume) in [("format", "sdb1:57"), ("mount", "sdb1"), ("mount", "sdb1:"), ("mount", "sdb1:0"), ("mount", "../sdb1:5"),
                                 ("mount", "/dev/sdb1:5"), ("mount", "sdb1:5 --bind"), ("mount", "-"), ("tidy", "sdb1:57"), ("eject", "dm-0:3")] {
            assert!(!valid_removable_media(action, volume), "{action} {volume}");
        }
    }

    #[test]
    fn monitor_brightness_takes_only_a_connector_and_a_percentage() {
        use super::valid_monitor_brightness;
        assert!(is_user_first_operation(&["monitor-brightness".to_string()]), "no password for a monitor's brightness");
        assert!(valid_monitor_brightness(r#"{"output":"HDMI-A-1"}"#));
        assert!(valid_monitor_brightness(r#"{"output":"DP-2","percent":0}"#));
        for bad in [
            "", "[]", "{}", r#"{"percent":5}"#, r#"{"output":"DP-2","percent":101}"#, r#"{"output":"DP-2","percent":-1}"#,
            r#"{"output":"DP-2","percent":5.5}"#, r#"{"output":"DP-2","percent":null}"#, r#"{"output":"DP-2","code":16}"#,
            r#"{"output":"../i2c-1","percent":5}"#, r#"{"output":5}"#,
        ] {
            assert!(!valid_monitor_brightness(bad), "{bad}");
        }
    }

    #[test]
    fn sign_in_scale_takes_only_connectors_and_offered_steps() {
        use super::valid_sign_in_scale;
        assert!(is_user_first_operation(&["sign-in-scale-set".to_string()]), "no password for the sign-in screen's size");
        assert!(is_user_first_operation(&["printer-discover".to_string()]));
        assert!(!is_user_first_operation(&["printer-manage".to_string(), "{}".to_string()]), "printers are everyone's");
        assert!(valid_sign_in_scale(r#"{"screens":[{"output":"eDP-1","scale":1.5},{"output":"HDMI-A-1","scale":1}]}"#));
        for bad in [
            "", "[]", "{}", r#"{"screens":[]}"#,
            r#"{"screens":[{"output":"eDP-1","scale":1.3}]}"#,
            r#"{"screens":[{"output":"eDP-1","scale":"1.5"}]}"#,
            r#"{"screens":[{"output":"../eDP-1","scale":1.5}]}"#,
            r#"{"screens":[{"output":"eDP-1]\nmode=off-1","scale":1.5}]}"#,
            r#"{"screens":[{"output":"eDP","scale":1.5}]}"#,
            r#"{"screens":[{"output":"eDP-1","scale":1.5,"uid":0}]}"#,
            r#"{"screens":[{"output":"eDP-1","scale":1.5}],"path":"/etc"}"#,
        ] {
            assert!(!valid_sign_in_scale(bad), "{bad}");
        }
        let many = vec![r#"{"output":"DP-1","scale":1.5}"#; 9].join(",");
        assert!(!valid_sign_in_scale(&format!(r#"{{"screens":[{many}]}}"#)));
    }

    #[test]
    fn the_login_screen_follows_a_theme_and_everything_else_needs_the_window() {
        let verb = |payload: &str| ["login-screen-set".to_string(), payload.to_string()];
        assert!(is_user_first_operation(&verb(r#"{"settings":{"theme":"light"}}"#)));
        for approved in [
            r#"{"settings":{"theme":"light","defaultUser":"a"}}"#,
            r#"{"settings":{"theme":"light"},"background":{"resolved":"x"}}"#,
            r#"{"background":{"resolved":"x"}}"#,
        ] {
            assert!(!is_user_first_operation(&verb(approved)), "{approved}");
            assert!(super::valid_login_screen(approved), "{approved}");
        }
        assert!(!is_user_first_operation(&["login-screen-picture-set".to_string(), "/a.jpg".to_string()]));
        for bad in ["", "[]", "{}", r#"{"settings":{}}"#, r#"{"settings":{"theme":"light"},"path":{"a":1}}"#, r#"{"settings":"x"}"#] {
            assert!(!super::valid_login_screen(bad), "{bad}");
        }
    }

    #[test]
    fn a_photo_is_ones_own_and_somebody_elses_needs_the_window() {
        let verb = |words: &[&str]| words.iter().map(|word| word.to_string()).collect::<Vec<_>>();
        assert!(is_user_first_operation(&verb(&["sign-in-photo-set", "/a.png"])));
        assert!(is_user_first_operation(&verb(&["sign-in-photo-remove"])));
        assert!(!is_user_first_operation(&verb(&["sign-in-photo-remove", "1001"])));
        assert!(super::valid_uid("1001") && !super::valid_uid("") && !super::valid_uid("../1") && !super::valid_uid("12345678901"));
    }

    #[test]
    fn a_login_picture_is_handed_over_sealed() {
        use std::os::fd::AsRawFd;
        let path = std::env::temp_dir().join(format!("login-picture-{}", std::process::id()));
        std::fs::write(&path, b"picture").unwrap();
        let fd = super::sealed_picture(path.to_str().unwrap()).unwrap();
        std::fs::remove_file(&path).unwrap();
        let wanted = nix::libc::F_SEAL_SEAL | nix::libc::F_SEAL_SHRINK | nix::libc::F_SEAL_GROW | nix::libc::F_SEAL_WRITE;
        assert_eq!(unsafe { nix::libc::fcntl(fd.as_raw_fd(), nix::libc::F_GET_SEALS) }, wanted);
        assert!(super::sealed_picture("/dev/zero").is_err() && super::sealed_picture("/").is_err());
    }

    #[test]
    fn android_standard_folders_and_moves_are_limited_to_the_standard_set() {
        let standard = r#"[{"id":"Downloads","mode":"rw","device":"1","inode":"2","standard":true}]"#;
        assert!(super::android_folders(standard));
        assert!(super::android_move(standard));
        for bad in [standard.replace("Downloads", "Projects"), standard.replace("true", "false"),
                    standard.replace("true", "\"yes\"")] {
            assert!(!super::android_folders(&bad));
            assert!(!super::android_move(&bad));
        }
        let plain = r#"[{"id":"Downloads","mode":"rw","device":"1","inode":"2"}]"#;
        assert!(super::android_folders(plain));
        assert!(!super::android_move(plain), "a move covers only standard folders");
        let id = "0123abcd-0000-4000-8000-0123456789ab".to_owned();
        let args = |action: &str| vec!["android-box".to_owned(), action.to_owned(), id.clone(), "wayland-1".to_owned()];
        assert!(super::android_lease(&args(&format!("move-folders:{standard}"))));
        assert!(!super::android_lease(&args(&format!("move-folders:{plain}"))));
    }

    #[test]
    fn other_programs_of_the_account_cannot_read_its_memory() {
        let dumpable = || unsafe { nix::libc::prctl(nix::libc::PR_GET_DUMPABLE, 0, 0, 0, 0) };
        let before = dumpable();
        assert!(!super::make_undumpable("/"), "a development image stays as it is");
        assert_eq!(dumpable(), before);
        assert!(super::make_undumpable("/nonexistent/development-mode"));
        assert_eq!(dumpable(), 0);
        unsafe { nix::libc::prctl(nix::libc::PR_SET_DUMPABLE, before, 0, 0, 0) };
        let source = include_str!("main.rs");
        let main = &source[source.find("\nfn main()").unwrap()..];
        assert!(main.find("make_undumpable(DEVELOPMENT_MARKER)").unwrap() < main.find("UnixListener::bind").unwrap());
    }

    #[test]
    fn android_box_lease_has_no_path_uid_or_arbitrary_action() {
        let mut args = vec!["android-box".to_owned(), "claim".to_owned(),
            "4df64823-c28b-4296-a770-c8569a052c05".to_owned(), "wayland-0".to_owned()];
        assert!(is_user_first_operation(&args));
        // The Box's Camera setting picks the camera start (Root1 binds the host camera only then).
        for action in ["check-data", "configure", "versions", "theme-dark", "theme-light", "delete-data", "remove:org.demo.App",
                       "start-vanilla-camera", "start-gapps-camera"] {
            args[1] = action.to_owned();
            assert!(is_user_first_operation(&args));
        }
        for (index, value) in [(1, "reset"), (1, "theme-auto"), (1, "theme-dark extra"), (1, "start-vanilla-camera-x"), (1, "start-camera"), (1, "remove:org..demo"), (1, "remove:org.demo arg"), (2, "1000"), (3, "../wayland-0"), (3, "wayland-")] {
            let mut invalid = args.clone();
            invalid[index] = value.into();
            assert!(!is_user_first_operation(&invalid));
        }
        args.push("1000".into());
        assert!(!is_user_first_operation(&args));
    }
}
