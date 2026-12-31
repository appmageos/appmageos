//! Restrict the listener to a private runtime directory and same-UID clients.
use std::{
    io,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::PathBuf,
    time::Duration,
};
use tokio::{
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::timeout,
};

fn uid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

pub fn path(kind: &str, requested: Option<String>) -> io::Result<PathBuf> {
    let runtime = PathBuf::from(
        std::env::var_os("XDG_RUNTIME_DIR")
            .ok_or_else(|| io::Error::other("missing runtime directory"))?,
    );
    let meta = std::fs::symlink_metadata(&runtime)?;
    if !runtime.is_absolute() || !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("runtime directory must be private"));
    }
    let path = runtime.join(format!("appmage-speech-{kind}.sock"));
    if requested.as_ref().is_some_and(|s| PathBuf::from(s) != path) {
        return Err(io::Error::other("invalid speech socket"));
    }
    Ok(path)
}

async fn bind(path: &PathBuf) -> io::Result<UnixListener> {
    if let Ok(meta) = tokio::fs::symlink_metadata(path).await {
        if !meta.file_type().is_socket() || meta.uid() != uid() {
            return Err(io::Error::other("unexpected file in socket location"));
        }
        match timeout(Duration::from_secs(1), UnixStream::connect(path)).await {
            Ok(Err(e)) if e.kind() == io::ErrorKind::ConnectionRefused => {
                tokio::fs::remove_file(path).await?;
            }
            _ => return Err(io::ErrorKind::AddrInUse.into()),
        }
    }
    let listener = UnixListener::bind(path)?;
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    Ok(listener)
}

pub async fn serve<F, Fut>(path: PathBuf, handler: F)
where
    F: Fn(UnixStream, String) -> Fut + Send + Sync + Clone + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = bind(&path)
        .await
        .expect("cannot bind private speech socket");
    let mut clients = JoinSet::new();
    let mut last = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(last + Duration::from_secs(120)), if clients.is_empty() => break,
            Some(result) = clients.join_next(), if !clients.is_empty() => {
                if matches!(result, Ok(true)) { last = tokio::time::Instant::now(); }
            }
            accepted = listener.accept(), if clients.len() < 16 => {
                let Ok((stream, _)) = accepted else { break };
                if stream.peer_cred().map(|c| c.uid()).ok() != Some(uid()) { continue; }
                let run = handler.clone();
                clients.spawn(async move {
                    let Ok(Some(head)) = timeout(Duration::from_secs(5), super::peek_head(&stream)).await
                        else { return false };
                    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("").split('?').next().unwrap_or("");
                    if !matches!((method,path),
                        ("GET", "/health" | "/v1/stt") | ("POST", "/v1/audio/speech" | "/v1/self-check"))
                    {
                        super::respond_http(stream, 404, "application/json", br#"{"error":"unsupported route"}"#).await;
                        return false;
                    }
                    run(stream, path.to_owned()).await;
                    path != "/health"
                });
            }
        }
    }
    let _ = tokio::fs::remove_file(&path).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn never_replace_files_or_live_sockets() {
        let dir = std::env::temp_dir().join(format!("speech-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let p = dir.join("test.sock");
        std::fs::write(&p, b"keep").unwrap();
        assert!(bind(&p).await.is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"keep");
        std::fs::remove_file(&p).unwrap();
        let first = bind(&p).await.unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().mode() & 0o777, 0o600);
        assert!(bind(&p).await.is_err());
        drop(first);
        drop(bind(&p).await.unwrap());
        std::fs::remove_file(p).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
