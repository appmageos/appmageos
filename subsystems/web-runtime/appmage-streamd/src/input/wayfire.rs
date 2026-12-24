//! What a remote session asks the running Wayfire: whether it takes touchpad gestures (the plugin
//! with the method is loaded at login and stays the old one after an update until the next login,
//! so it is asked, not assumed), and to wake screens that sleep.
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const GESTURE_METHOD: &str = "appmage/touchpad-gesture";
const WAKE_METHOD: &str = "appmage/wake-screens";
const MAX_ANSWER: u32 = 1024 * 1024;

pub async fn takes_gestures(wayland_display: &str) -> bool {
    let Some(socket) = socket_of(wayland_display) else { return false; };
    asks(&socket).await
}

/// Screens that sleep come on, as if somebody moved the mouse; a lock stays. False when the
/// compositor didn't answer or doesn't know the request.
pub async fn wake_screens(wayland_display: &str) -> bool {
    let Some(socket) = socket_of(wayland_display) else { return false; };
    wakes(&socket).await
}

fn socket_of(wayland_display: &str) -> Option<PathBuf> {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")?;
    Some(PathBuf::from(runtime).join(format!("wayfire-{wayland_display}-.socket")))
}

async fn wakes(socket: &Path) -> bool {
    tokio::time::timeout(Duration::from_secs(1), call(socket, WAKE_METHOD)).await.ok().flatten()
        .is_some_and(|answer| answer["result"] == "ok")
}

async fn asks(socket: &Path) -> bool {
    tokio::time::timeout(Duration::from_secs(1), methods(socket)).await.ok().flatten()
        .is_some_and(|methods| methods.iter().any(|m| m == GESTURE_METHOD))
}

async fn methods(socket: &Path) -> Option<Vec<serde_json::Value>> {
    call(socket, "list-methods").await?.get("methods")?.as_array().cloned()
}

async fn call(socket: &Path, method: &str) -> Option<serde_json::Value> {
    let mut stream = UnixStream::connect(socket).await.ok()?;
    let request = serde_json::json!({ "method": method, "data": {} }).to_string();
    // Wayfire's IPC frames: the length in the machine's byte order, then JSON.
    stream.write_all(&(request.len() as u32).to_ne_bytes()).await.ok()?;
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut length = [0u8; 4];
    stream.read_exact(&mut length).await.ok()?;
    let length = u32::from_ne_bytes(length);
    if length > MAX_ANSWER { return None; }
    let mut answer = vec![0u8; length as usize];
    stream.read_exact(&mut answer).await.ok()?;
    serde_json::from_slice(&answer).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A compositor that expects one request and gives one answer.
    async fn compositor(name: &str, method: &'static str, answer: serde_json::Value) -> (PathBuf, tokio::task::JoinHandle<()>) {
        let path = std::env::temp_dir().join(format!("appmage-wayfire-{name}-{}.socket", std::process::id()));
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut length = [0u8; 4];
            stream.read_exact(&mut length).await.unwrap();
            let mut request = vec![0u8; u32::from_ne_bytes(length) as usize];
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&request).unwrap()["method"], method);
            let text = answer.to_string();
            stream.write_all(&(text.len() as u32).to_ne_bytes()).await.unwrap();
            stream.write_all(text.as_bytes()).await.unwrap();
        });
        (path, server)
    }

    async fn answered(name: &str, answer: serde_json::Value) -> bool {
        let (path, server) = compositor(name, "list-methods", answer).await;
        let result = asks(&path).await;
        server.await.unwrap();
        let _ = std::fs::remove_file(&path);
        result
    }

    #[tokio::test]
    async fn a_wake_counts_only_when_the_compositor_did_it() {
        for (name, answer, woke) in [
            ("wake", serde_json::json!({ "result": "ok" }), true),
            ("wake-unknown", serde_json::json!({ "error": "No such method found!" }), false),
        ] {
            let (path, server) = compositor(name, WAKE_METHOD, answer).await;
            assert_eq!(wakes(&path).await, woke, "{name}");
            server.await.unwrap();
            let _ = std::fs::remove_file(&path);
        }
        assert!(!wakes(Path::new("/nonexistent/wayfire.socket")).await);
    }

    #[tokio::test]
    async fn gestures_are_offered_only_when_the_running_compositor_has_them() {
        assert!(answered("new", serde_json::json!({ "methods": ["stipc/ping", GESTURE_METHOD] })).await);
        assert!(!answered("old", serde_json::json!({ "methods": ["stipc/ping"] })).await, "the plugin from before the update");
        assert!(!answered("error", serde_json::json!({ "error": "no" })).await);
        assert!(!asks(Path::new("/nonexistent/wayfire.socket")).await);
    }
}
