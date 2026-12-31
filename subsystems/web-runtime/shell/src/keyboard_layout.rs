//! The active keyboard layout for the shell's own password dialog, which has no page of the OS behind it.
//! Asked of the compositor (`appmage/keyboard-state`, wayfire-remote keyboard/keyboard-layouts.hpp).

use serde_json::{json, Value};
use std::io::{Error, ErrorKind, Read, Result, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

const ANSWER_WITHIN: Duration = Duration::from_secs(2);
const LONGEST_ANSWER: usize = 1 << 20;

/// Wayfire's own socket: `$XDG_RUNTIME_DIR/wayfire-<display>-.socket`, or what it put in WAYFIRE_SOCKET.
fn socket_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("WAYFIRE_SOCKET").filter(|path| !path.is_empty()) {
        return Some(path.into());
    }
    let display = std::env::var("WAYLAND_DISPLAY").ok()?;
    let name = Path::new(&display).file_name()?.to_str()?;
    Some(Path::new(&std::env::var_os("XDG_RUNTIME_DIR")?).join(format!("wayfire-{name}-.socket")))
}

/// One call: a length of four bytes, then JSON, both ways.
fn call(socket: &Path, method: &str, data: Value) -> Result<Value> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(ANSWER_WITHIN))?;
    stream.set_write_timeout(Some(ANSWER_WITHIN))?;
    let request = json!({ "method": method, "data": data }).to_string();
    stream.write_all(&(request.len() as u32).to_le_bytes())?;
    stream.write_all(request.as_bytes())?;
    let mut length = [0u8; 4];
    stream.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    if length > LONGEST_ANSWER {
        return Err(Error::new(ErrorKind::InvalidData, "answer too long"));
    }
    let mut answer = vec![0u8; length];
    stream.read_exact(&mut answer)?;
    Ok(serde_json::from_slice(&answer)?)
}

/// What the dialog shows: the active layout's name, and whether there is another one to go to.
fn shown(state: &Value) -> Value {
    let layouts = state["layouts"].as_array().map(Vec::as_slice).unwrap_or_default();
    let name = state["index"].as_u64().and_then(|index| layouts.get(index as usize)).and_then(|layout| layout["name"].as_str());
    match name {
        Some(name) if layouts.len() > 1 => json!({ "name": gtk4::glib::dgettext(Some("xkeyboard-config"), name).as_str() }),
        _ => Value::Null,
    }
}

/// The active layout, after going to the next one when `next`. Null when there is only one or the
/// compositor cannot say. Never on the main thread's time.
pub async fn active(next: bool) -> Value {
    let answer = gtk4::gio::spawn_blocking(move || {
        let socket = socket_path()?;
        if next { call(&socket, "appmage/set-keyboard-layout", json!({ "next": true })) } else { call(&socket, "appmage/keyboard-state", json!({})) }.ok()
    });
    answer.await.ok().flatten().map(|state| shown(&state)).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn one_layout_shows_nothing_and_several_show_the_active_one() {
        let layouts = json!([{ "name": "Russian", "latin": false }, { "name": "English (US)", "latin": true }]);
        assert_eq!(shown(&json!({ "layouts": layouts, "index": 0 }))["name"], "Russian");
        assert!(shown(&json!({ "layouts": [{ "name": "Russian" }], "index": 0 })).is_null());
        assert!(shown(&json!({ "layouts": layouts, "index": 9 })).is_null());
        assert!(shown(&json!({ "error": "No such method found!" })).is_null(), "a compositor from before the update");
    }

    #[test]
    fn a_call_is_a_length_and_json_both_ways() {
        let path = std::env::temp_dir().join(format!("keyboard-layout-{}.socket", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut length = [0u8; 4];
            stream.read_exact(&mut length).unwrap();
            let mut request = vec![0u8; u32::from_le_bytes(length) as usize];
            stream.read_exact(&mut request).unwrap();
            let answer = b"{\"index\":1}";
            stream.write_all(&(answer.len() as u32).to_le_bytes()).unwrap();
            stream.write_all(answer).unwrap();
            serde_json::from_slice::<Value>(&request).unwrap()
        });
        let answer = call(&path, "appmage/set-keyboard-layout", json!({ "next": true })).unwrap();
        assert_eq!(answer["index"], 1);
        let request = server.join().unwrap();
        assert_eq!(request["method"], "appmage/set-keyboard-layout");
        assert_eq!(request["data"]["next"], true);
        let _ = std::fs::remove_file(&path);
    }
}
