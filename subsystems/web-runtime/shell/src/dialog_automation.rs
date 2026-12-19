// Dev-only: lets approved dev tooling answer the trusted administrator
// password dialog the way a person would, so demo recordings and tests do not
// wait for a person (`just instance auth-prompt`,
// see project/docs/architecture/specs/dev-instance-tooling.md).
//
// The dialog still appears and is answered through its own controls: the
// password is typed into its own field and its own Continue button is clicked,
// so the attempt travels the normal path (dialog -> source page validator ->
// OSElevationRpc.requestElevation -> PAM). Nothing here grants anything.
//
// Boundaries:
// - Only on dev images: the listener exists only when DEV_MARKER exists.
// - Only root may connect (SO_PEERCRED uid 0); the socket lives in the
//   session's own 0700 runtime directory.
// - Only transactional password dialogs (admin elevation) can be answered;
//   alerts, confirmations and app secret prompts (e.g. Wi-Fi) never.
// - The secret is never logged, echoed or stored: it is used once to type
//   into the dialog field, and `list` reports only metadata.
//
// Protocol: one JSON line per connection, one JSON line back.
//   {"op":"list"}                          -> {"ok":true,"pid","uid","dialogs":[...]}
//   {"op":"answer","id":"…","secret":"…"}  -> {"ok":true,"state":"typing"} | {"ok":false,"code"}

use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Once;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const DEV_MARKER: &str = "/usr/lib/appmage/development-mode";
const MAX_RECORDS: usize = 32;
const MAX_REQUEST_BYTES: u64 = 8192;
const TYPE_DELAY_MS: u32 = 55;

#[derive(Clone, Debug, PartialEq)]
pub struct DialogRecord {
    pub id: String,
    pub seq: u64,
    pub dialog_type: String,
    pub password: bool,
    pub transactional: bool,
    pub title: String,
    pub app_name: String,
    pub purpose: String,
    pub scopes: Vec<String>,
    pub user: String,
    pub source: String,
    pub created_ms: u64,
    pub updated_ms: u64,
    /// pending, typing, validating, failed (open, last attempt refused),
    /// authorized, cancelled, answered (non-secret result), closed
    pub state: String,
    pub error: String,
    pub attempts: u32,
    pub tool_answered: bool,
}

thread_local! {
    static RECORDS: RefCell<VecDeque<DialogRecord>> = RefCell::new(VecDeque::new());
    static SEQ: Cell<u64> = Cell::new(0);
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The metadata kept for one native dialog request. Pure, so it is tested.
pub fn record_from_request(request: &Value, source: &str, seq: u64, now: u64) -> DialogRecord {
    let dialog_type = request["type"].as_str().unwrap_or("alert").to_string();
    let password = request["password"].as_bool().unwrap_or(dialog_type == "prompt-password");
    let text = |key: &str| request[key].as_str().unwrap_or("").chars().take(300).collect::<String>();
    DialogRecord {
        id: text("id"),
        seq,
        password,
        transactional: request["transactionalValidation"].as_bool().unwrap_or(false),
        title: text("title"),
        app_name: text("appName"),
        purpose: text("purpose"),
        scopes: request["scopes"].as_array()
            .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default(),
        user: text("user"),
        source: source.chars().take(300).collect(),
        created_ms: now,
        updated_ms: now,
        state: "pending".to_string(),
        error: String::new(),
        attempts: 0,
        tool_answered: false,
        dialog_type,
    }
}

fn update(id: &str, change: impl FnOnce(&mut DialogRecord)) {
    RECORDS.with(|records| {
        if let Some(record) = records.borrow_mut().iter_mut().find(|r| r.id == id) {
            change(record);
            record.updated_ms = now_ms();
        }
    });
}

/// A native dialog was shown. `source` is the asking page's URI.
pub fn record_opened(request: &Value, source: &str) {
    let seq = SEQ.with(|s| { s.set(s.get() + 1); s.get() });
    let record = record_from_request(request, source, seq, now_ms());
    RECORDS.with(|records| {
        let mut records = records.borrow_mut();
        records.retain(|r| r.id != record.id);
        records.push_back(record);
        while records.len() > MAX_RECORDS { records.pop_front(); }
    });
}

/// The dialog submitted one password attempt to its page's validator.
pub fn record_attempt(id: &str) {
    update(id, |r| { r.state = "validating".into(); r.attempts += 1; r.error.clear(); });
}

/// The page's validator answered the attempt (granted or refused).
pub fn record_validation(id: &str, ok: bool, error: &str) {
    update(id, |r| {
        r.state = if ok { "authorized" } else { "failed" }.into();
        r.error = if ok { String::new() } else { error.chars().take(200).collect() };
    });
}

/// The dialog went away (answered, cancelled, or its window closed).
pub fn record_closed(id: &str, result: &Value) {
    update(id, |r| {
        if r.state == "authorized" { return; }
        r.state = if result["cancelled"].as_bool().unwrap_or(false) { "cancelled" } else { "answered" }.into();
    });
}

/// Whether the tool may type into this dialog: only an open, transactional
/// password prompt (admin elevation) that names its user and is not already
/// being answered. Pure, so it is tested.
pub fn answerable(record: &DialogRecord) -> Result<(), &'static str> {
    if !(record.password && record.transactional) { return Err("NOT_AN_ADMIN_PROMPT"); }
    if record.user.is_empty() { return Err("NO_USER"); }
    match record.state.as_str() {
        "pending" | "failed" => Ok(()),
        "typing" | "validating" => Err("BUSY"),
        _ => Err("NOT_OPEN"),
    }
}

/// The script run in the dialog's own page: types the secret into its
/// password field (masked: the reveal toggle is reset first) and clicks its
/// own Continue button, exactly what a person does. Pure, so it is tested.
pub fn fill_script(secret: &str) -> String {
    let secret = serde_json::to_string(secret).unwrap_or_else(|_| "\"\"".to_string());
    format!(r#"(() => {{
  const input = document.getElementById('dialog-input');
  const ok = document.getElementById('ok');
  if (!input || !ok || ok.disabled || input.disabled) return 'not-ready';
  let secret = {secret};
  input.type = 'password';
  input.focus();
  input.value = '';
  let i = 0;
  const step = () => {{
    if (i < secret.length) {{
      input.value += secret[i++];
      input.dispatchEvent(new Event('input', {{ bubbles: true }}));
      setTimeout(step, {TYPE_DELAY_MS});
    }} else {{
      secret = '';
      setTimeout(() => ok.click(), 300);
    }}
  }};
  step();
  return 'typing';
}})()"#)
}

fn record_json(r: &DialogRecord) -> Value {
    json!({
        "id": r.id, "seq": r.seq, "type": r.dialog_type, "password": r.password,
        "transactional": r.transactional, "title": r.title, "appName": r.app_name,
        "purpose": r.purpose, "scopes": r.scopes, "user": r.user, "source": r.source,
        "createdMs": r.created_ms, "updatedMs": r.updated_ms, "state": r.state,
        "error": r.error, "attempts": r.attempts, "toolAnswered": r.tool_answered
    })
}

fn list_on_main() -> Value {
    let dialogs: Vec<Value> = RECORDS.with(|records| records.borrow().iter().map(record_json).collect());
    json!({ "ok": true, "pid": std::process::id(), "uid": nix::unistd::getuid().as_raw(), "dialogs": dialogs })
}

fn answer_on_main(id: String, secret: String, reply: mpsc::Sender<Value>) {
    let record = RECORDS.with(|records| records.borrow().iter().find(|r| r.id == id).cloned());
    let Some(record) = record else { let _ = reply.send(json!({ "ok": false, "code": "NOT_FOUND" })); return; };
    if let Err(code) = answerable(&record) { let _ = reply.send(json!({ "ok": false, "code": code })); return; }
    let Some(webview) = crate::bridge::native_dialog_webview(&id) else {
        let _ = reply.send(json!({ "ok": false, "code": "NOT_OPEN" }));
        return;
    };
    update(&id, |r| { r.state = "typing".into(); r.tool_answered = true; });
    crate::bridge::log_info(&format!("[dialog] {id}: answered by the dev auth-prompt tool (dev image only)"));
    use webkit6::prelude::*;
    let id_after = id.clone();
    webview.evaluate_javascript(&fill_script(&secret), None, None, gtk4::gio::Cancellable::NONE, move |outcome| {
        let state = outcome.ok().map(|v| v.to_str().to_string()).unwrap_or_default();
        if state != "typing" { update(&id_after, |r| { if r.state == "typing" { r.state = "pending".into(); } }); }
        let _ = reply.send(if state == "typing" { json!({ "ok": true, "state": "typing" }) } else { json!({ "ok": false, "code": "NOT_READY" }) });
    });
}

fn peer_uid(stream: &UnixStream) -> Option<u32> {
    use nix::libc;
    let mut cred = libc::ucred { pid: 0, uid: u32::MAX, gid: 0 };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: getsockopt writes at most `len` bytes into `cred`, a properly sized ucred.
    let rc = unsafe {
        libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
            &mut cred as *mut libc::ucred as *mut libc::c_void, &mut len)
    };
    (rc == 0).then_some(cred.uid)
}

/// Runs `op` on the GTK main thread (where the dialogs live) and waits for its reply.
fn on_main(op: impl FnOnce(mpsc::Sender<Value>) + Send + 'static) -> Value {
    let (tx, rx) = mpsc::channel();
    gtk4::glib::MainContext::default().invoke(move || op(tx));
    rx.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| json!({ "ok": false, "code": "TIMEOUT" }))
}

fn handle(stream: UnixStream) {
    let reply = |mut stream: &UnixStream, value: Value| { let _ = writeln!(stream, "{value}"); };
    if peer_uid(&stream) != Some(0) { reply(&stream, json!({ "ok": false, "code": "FORBIDDEN" })); return; }
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut line = String::new();
    if BufReader::new((&stream).take(MAX_REQUEST_BYTES)).read_line(&mut line).is_err() { return; }
    let request: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
    line.clear();
    let op = request["op"].as_str().unwrap_or("").to_string();
    let response = match op.as_str() {
        "list" => on_main(|tx| { let _ = tx.send(list_on_main()); }),
        "answer" => {
            let id = request["id"].as_str().unwrap_or("").to_string();
            let secret = request["secret"].as_str().unwrap_or("").to_string();
            drop(request);
            if id.is_empty() || secret.is_empty() { json!({ "ok": false, "code": "BAD_REQUEST" }) }
            else { on_main(move |tx| answer_on_main(id, secret, tx)) }
        }
        _ => json!({ "ok": false, "code": "BAD_REQUEST" }),
    };
    reply(&stream, response);
}

/// Starts this process's listener once (dev images only). Socket:
/// $XDG_RUNTIME_DIR/appmage/native-dialogs/<pid>.sock
pub fn ensure_listener() {
    static START: Once = Once::new();
    START.call_once(|| {
        if !std::path::Path::new(DEV_MARKER).is_file() { return; }
        let Ok(runtime) = std::env::var("XDG_RUNTIME_DIR") else { return; };
        let dir = std::path::Path::new(&runtime).join("appmage/native-dialogs");
        if std::fs::create_dir_all(&dir).is_err() { return; }
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        // Sockets of shell processes that are gone.
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if let Some(pid) = name.strip_suffix(".sock") {
                    if !std::path::Path::new(&format!("/proc/{pid}")).exists() { let _ = std::fs::remove_file(entry.path()); }
                }
            }
        }
        let path = dir.join(format!("{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let Ok(listener) = UnixListener::bind(&path) else { return; };
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        crate::bridge::log_info(&format!("[dialog] dev auth-prompt listener at {} (root only)", path.display()));
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                std::thread::spawn(move || handle(stream));
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admin_request() -> Value {
        json!({ "id": "dialog-1", "type": "prompt-password", "password": true, "sensitive": true,
            "transactionalValidation": true, "title": "Administrator Privileges", "appName": "Settings",
            "purpose": "Run Settings with administrator privileges", "scopes": ["settings.system", "storage.manage"],
            "user": "alex" })
    }

    #[test]
    fn records_admin_prompt_metadata_only() {
        let r = record_from_request(&admin_request(), "app://settings", 3, 10);
        assert_eq!(r.scopes, vec!["settings.system", "storage.manage"]);
        assert_eq!(r.user, "alex");
        assert_eq!(r.state, "pending");
        assert!(r.password && r.transactional);
        let shown = record_json(&r).to_string();
        assert!(!shown.contains("secret") && !shown.contains("value"), "a record never carries an answer");
    }

    #[test]
    fn only_open_admin_password_prompts_are_answerable() {
        let admin = record_from_request(&admin_request(), "", 1, 0);
        assert_eq!(answerable(&admin), Ok(()));
        let mut failed = admin.clone(); failed.state = "failed".into();
        assert_eq!(answerable(&failed), Ok(()), "a refused attempt leaves the dialog open for another");
        for (state, code) in [("typing", "BUSY"), ("validating", "BUSY"), ("authorized", "NOT_OPEN"), ("cancelled", "NOT_OPEN"), ("closed", "NOT_OPEN")] {
            let mut r = admin.clone(); r.state = state.into();
            assert_eq!(answerable(&r), Err(code), "{state}");
        }
        let mut wifi = admin.clone(); wifi.transactional = false;
        assert_eq!(answerable(&wifi), Err("NOT_AN_ADMIN_PROMPT"), "an app's own secret prompt is never answered");
        let confirm = record_from_request(&json!({ "id": "c", "type": "confirm" }), "", 2, 0);
        assert_eq!(answerable(&confirm), Err("NOT_AN_ADMIN_PROMPT"));
        let mut anonymous = admin.clone(); anonymous.user.clear();
        assert_eq!(answerable(&anonymous), Err("NO_USER"));
    }

    #[test]
    fn fill_script_types_masked_and_clicks_the_dialogs_own_button() {
        let script = fill_script("pa'ss\"wd");
        assert!(script.contains(r#""pa'ss\"wd""#), "the secret is a JSON string literal");
        assert!(script.contains("input.type = 'password'"), "the reveal toggle can never show it on screen");
        assert!(script.contains("ok.click()"), "submits through the dialog's own button");
        assert!(!script.contains("__appmageDialogValidate") && !script.contains("appmageDialogResult"), "never short-cuts the dialog");
    }

    #[test]
    fn listener_is_dev_only_and_root_only() {
        let source = include_str!("dialog_automation.rs");
        let start = &source[source.find("pub fn ensure_listener").unwrap()..];
        assert!(start.contains("is_file() { return; }"), "no development-mode marker, no listener");
        let handle = &source[source.find("fn handle(").unwrap()..];
        assert!(handle.contains("peer_uid(&stream) != Some(0)"), "only root may connect");
        for (at, _) in source.match_indices("log_info(") {
            let call = &source[at..at + source[at..].find(';').unwrap()];
            assert!(!call.contains("secret"), "the secret is never logged: {call}");
        }
    }
}
