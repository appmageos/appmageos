//! A full picture for a capture that starts on a still screen.
//!
//! The compositor sends a capture only what changed, and remembers that per client. The portal's
//! client lives as long as the desktop, so every session after the first saw nothing on a monitor
//! where nothing moved. Setting nothing in our magnifier plugin draws every monitor once more.
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

/// It repaints after every request (appmage-a11y.cpp, `apply`), and an empty one changes no setting.
const REQUEST: &str = r#"{"method":"appmage-a11y/set","data":{}}"#;
/// Our own plugin's description of the desktop; `activeOutput` in it is the monitor in use.
const STATE: &str = r#"{"method":"appmage/get-state","data":{}}"#;
const ANSWER_WITHIN: Duration = Duration::from_secs(2);
/// Longer than any answer to these requests.
const MAX_ANSWER: u32 = 4 * 1024 * 1024;

/// Wayfire's own socket for this display: `wayfire-<display>-<suffix>.socket`.
fn socket(runtime: &Path, display: &str) -> Option<PathBuf> {
    let start = format!("wayfire-{display}-");
    std::fs::read_dir(runtime).ok()?.flatten().map(|entry| entry.path()).find(|path| {
        path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with(&start) && name.ends_with(".socket"))
    })
}

async fn ask(socket: &Path, request: &str) -> io::Result<serde_json::Value> {
    let mut stream = UnixStream::connect(socket).await?;
    stream.write_all(&(request.len() as u32).to_le_bytes()).await?;
    stream.write_all(request.as_bytes()).await?;
    let size = stream.read_u32_le().await?;
    if size > MAX_ANSWER {
        return Err(io::Error::other("the answer is too long"));
    }
    let mut answer = vec![0; size as usize];
    stream.read_exact(&mut answer).await?;
    let answer: serde_json::Value = serde_json::from_slice(&answer)?;
    match answer.get("error") {
        Some(error) => Err(io::Error::other(error.to_string())),
        None => Ok(answer),
    }
}

async fn ask_desktop(display: &str, request: &str) -> io::Result<serde_json::Value> {
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").ok_or_else(|| io::Error::other("no runtime folder"))?;
    let socket = socket(Path::new(&runtime), display).ok_or_else(|| io::Error::other("the compositor has no socket"))?;
    tokio::time::timeout(ANSWER_WITHIN, ask(&socket, request)).await.map_err(|_| io::Error::other("no answer"))?
}

/// Draws every monitor of the desktop on this Wayland display once more.
pub async fn repaint(display: &str) -> io::Result<()> {
    ask_desktop(display, REQUEST).await.map(|_| ())
}

/// The name of the monitor in use on this Wayland display.
pub async fn active_monitor(display: &str) -> io::Result<Option<String>> {
    let state = ask_desktop(display, STATE).await?;
    Ok(state["activeOutput"].as_str().filter(|name| !name.is_empty()).map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn asks_this_displays_compositor_to_change_nothing_and_reports_a_refusal() {
        let folder = std::env::temp_dir().join(format!("repaint-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("wayfire-wayland-10-.socket"), "").unwrap();
        let path = folder.join("wayfire-wayland-1-.socket");
        let _ = std::fs::remove_file(&path);
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        assert_eq!(socket(&folder, "wayland-1"), Some(path.clone()));
        assert_eq!(socket(&folder, "wayland-2"), None);
        let compositor = tokio::spawn(async move {
            for answer in [r#"{"zoom":1.0}"#, r#"{"error":"No such method found!"}"#] {
                let (mut client, _) = listener.accept().await.unwrap();
                let size = client.read_u32_le().await.unwrap();
                let mut body = vec![0; size as usize];
                client.read_exact(&mut body).await.unwrap();
                let asked: serde_json::Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(asked, serde_json::json!({ "method": "appmage-a11y/set", "data": {} }));
                client.write_all(&(answer.len() as u32).to_le_bytes()).await.unwrap();
                client.write_all(answer.as_bytes()).await.unwrap();
            }
        });
        assert!(ask(&path, REQUEST).await.is_ok());
        assert!(ask(&path, REQUEST).await.unwrap_err().to_string().contains("No such method"));
        compositor.await.unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
