use std::fs;
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tracing::{error, info, warn};

use crate::control::protocol::{ControlRequest, ControlResponse};
use crate::session::SessionManager;

pub struct StreamControlServer {
    socket_path: PathBuf,
    manager: SessionManager,
}

impl StreamControlServer {
    pub fn new(socket_path: PathBuf, manager: SessionManager) -> Self {
        Self {
            socket_path,
            manager,
        }
    }

    pub async fn run(&self) -> Result<(), String> {
        // Ensure parent directory exists
        if let Some(parent) = self.socket_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                format!("Failed to create socket directory {}: {}", parent.display(), e)
            })?;
        }

        // Remove stale socket if present
        if self.socket_path.exists() {
            let _ = fs::remove_file(&self.socket_path);
        }

        let listener = UnixListener::bind(&self.socket_path).map_err(|e| {
            format!("Failed to bind Unix socket {}: {}", self.socket_path.display(), e)
        })?;

        info!("StreamControlServer listening on {}", self.socket_path.display());

        loop {
            match listener.accept().await {
                Ok((stream, _addr)) => {
                    let mgr = self.manager.clone();
                    tokio::spawn(async move {
                        if let Err(e) = Self::handle_client(stream, mgr).await {
                            warn!("StreamControl client error: {}", e);
                        }
                    });
                }
                Err(e) => {
                    error!("Error accepting StreamControl connection: {}", e);
                    break;
                }
            }
        }

        // Cleanup on exit
        if self.socket_path.exists() {
            let _ = fs::remove_file(&self.socket_path);
        }

        Ok(())
    }

    async fn handle_client(mut stream: UnixStream, manager: SessionManager) -> Result<(), String> {
        let (read_half, mut write_half) = stream.split();
        let mut reader = BufReader::new(read_half);
        let mut line = String::new();

        while reader.read_line(&mut line).await.map_err(|e| e.to_string())? > 0 {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                line.clear();
                continue;
            }

            let response_json = match serde_json::from_str::<ControlRequest>(trimmed) {
                Ok(req) => match req {
                    ControlRequest::CreateSession(params) => {
                        info!(sessionId = %params.session_id, sourceType = %params.source_type, "IPC CreateSession");
                        match manager.create_session(params).await {
                            Ok(summary) => serde_json::to_string(&ControlResponse::ok(summary)).unwrap(),
                            Err(e) => serde_json::to_string(&ControlResponse::<()>::err(e)).unwrap(),
                        }
                    }
                    ControlRequest::CloseSession(params) => {
                        info!(sessionId = %params.session_id, "IPC CloseSession");
                        match manager.close_session(&params.session_id, params.reason).await {
                            Ok(()) => serde_json::to_string(&ControlResponse::ok("closed")).unwrap(),
                            Err(e) => serde_json::to_string(&ControlResponse::<()>::err(e)).unwrap(),
                        }
                    }
                    ControlRequest::UpdateSession(params) => {
                        info!(sessionId = %params.session_id, "IPC UpdateSession");
                        match manager.update_session(&params.session_id, params.display_target).await {
                            Ok(()) => serde_json::to_string(&ControlResponse::ok("updated")).unwrap(),
                            Err(e) => serde_json::to_string(&ControlResponse::<()>::err(e)).unwrap(),
                        }
                    }
                    ControlRequest::GetSession(params) => {
                        match manager.get_session(&params.session_id).await {
                            Ok(details) => serde_json::to_string(&ControlResponse::ok(details)).unwrap(),
                            Err(e) => serde_json::to_string(&ControlResponse::<()>::err(e)).unwrap(),
                        }
                    }
                    ControlRequest::ListSessions(_params) => {
                        let list = manager.list_sessions().await;
                        serde_json::to_string(&ControlResponse::ok(list)).unwrap()
                    }
                },
                Err(e) => serde_json::to_string(&ControlResponse::<()>::err(format!("Invalid request JSON: {}", e))).unwrap(),
            };

            write_half
                .write_all(format!("{}\n", response_json).as_bytes())
                .await
                .map_err(|e| e.to_string())?;

            line.clear();
        }

        Ok(())
    }
}
