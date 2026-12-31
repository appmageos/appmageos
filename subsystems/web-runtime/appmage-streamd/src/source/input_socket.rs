//! The connection to this session's appmage-remote-inputd: one JSON object a line.
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;
use tracing::debug;

pub struct InputSocket {
    session_id: String,
    path: PathBuf,
    stream: Option<UnixStream>,
    /// Sent first on every new connection, and again once it changed.
    first: Option<String>,
    first_is_due: bool,
}

impl InputSocket {
    pub fn new(session_id: &str) -> Self {
        Self { session_id: session_id.into(), path: format!("/run/appmage/remote-sessions/{session_id}/input.sock").into(), stream: None, first: None, first_is_due: true }
    }

    /// What the broker must know before the next event.
    pub fn begin_with(&mut self, first: Option<String>) {
        self.first = first;
        self.first_is_due = true;
    }

    /// Sends one event. Without a listener it is dropped: input is never kept for later.
    pub async fn send(&mut self, text: &str) {
        if !self.path.exists() { return; }
        let mut line = format!("{}\n", text.trim_end());
        let mut stream = match self.stream.take() {
            Some(stream) => stream,
            None => match UnixStream::connect(&self.path).await {
                Ok(stream) => {
                    self.first_is_due = true;
                    stream
                }
                Err(e) => {
                    debug!(sessionId = %self.session_id, "Cannot connect to input socket {}: {}", self.path.display(), e);
                    return;
                }
            },
        };
        if let (true, Some(first)) = (self.first_is_due, &self.first) { line = format!("{first}\n{line}"); }
        match stream.write_all(line.as_bytes()).await {
            Ok(()) => {
                self.stream = Some(stream);
                self.first_is_due = false;
            }
            Err(e) => debug!(sessionId = %self.session_id, "Input socket write failed, reconnecting: {}", e),
        }
    }

    pub fn close(&mut self) { self.stream = None; }
}
