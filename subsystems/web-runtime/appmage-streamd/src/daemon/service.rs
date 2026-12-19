use std::path::PathBuf;
use tokio::signal::unix::{signal, SignalKind};
use tracing::info;

use crate::control::StreamControlServer;
use crate::runtime::GlibBridge;
use crate::session::SessionManager;

pub enum SecurityScope {
    User,
    System,
}

pub struct StreamDaemonConfig {
    pub scope: SecurityScope,
    pub socket_path: Option<PathBuf>,
}

pub struct StreamDaemon {
    config: StreamDaemonConfig,
}

impl StreamDaemon {
    pub fn new(config: StreamDaemonConfig) -> Self {
        Self { config }
    }

    pub fn resolve_socket_path(&self) -> PathBuf {
        if let Some(ref path) = self.config.socket_path {
            return path.clone();
        }

        match self.config.scope {
            SecurityScope::User => {
                let runtime_dir = std::env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| {
                    let uid = nix::unistd::getuid();
                    format!("/run/user/{}", uid)
                });
                PathBuf::from(runtime_dir).join("appmage/streamd.sock")
            }
            SecurityScope::System => {
                let scoped = PathBuf::from("/run/appmage/streamd/streamd.sock");
                if scoped.parent().map(|p| p.exists()).unwrap_or(false) {
                    scoped
                } else {
                    PathBuf::from("/run/appmage/streamd.sock")
                }
            }
        }
    }

    pub async fn run(&self) -> Result<(), String> {
        let socket_path = self.resolve_socket_path();
        info!(
            scope = match self.config.scope { SecurityScope::User => "user", SecurityScope::System => "system" },
            socketPath = %socket_path.display(),
            "Starting appmage-streamd persistent daemon"
        );

        // 1. Initialize GLib MainContext thread
        let (bridge, _glib_thread) = GlibBridge::new();

        // 2. Initialize multi-session manager
        let manager = SessionManager::new(bridge);

        // 3. Start local StreamControlServer
        let server = StreamControlServer::new(socket_path.clone(), manager.clone());
        let server_mgr = manager.clone();

        let server_task = tokio::spawn(async move {
            if let Err(e) = server.run().await {
                tracing::error!("StreamControlServer exited with error: {}", e);
            }
        });

        // 4. Wait for shutdown signal (SIGINT / SIGTERM)
        let mut sigint = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
        let mut sigterm = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;

        tokio::select! {
            _ = sigint.recv() => {
                info!("Received SIGINT, initiating clean shutdown");
            }
            _ = sigterm.recv() => {
                info!("Received SIGTERM, initiating clean shutdown");
            }
        }

        // 5. Graceful draining
        info!("Closing all active stream sessions...");
        server_mgr.close_all().await;

        server_task.abort();
        if socket_path.exists() {
            let _ = std::fs::remove_file(&socket_path);
        }

        info!("appmage-streamd shutdown complete");
        Ok(())
    }
}
