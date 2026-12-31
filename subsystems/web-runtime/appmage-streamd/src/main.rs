#![allow(dead_code)]
#![allow(unused_imports)]

use clap::Parser;
use std::path::PathBuf;
use tracing::{error, info};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

// The library's modules, never `mod` lines here: those compile a second copy with statics of its own, and a flag set in
// one copy (runtime::STANDALONE_SESSION) is not seen in the other.
use appmage_streamd::{camera, capture_portal, clipboard, config, control, daemon, input, measure, record, runtime, session, source, webrtc};

use control::protocol::{ControlRequest, ControlResponse, CreateSessionParams, DisplayTarget, IceServerConfig};
use daemon::{SecurityScope, StreamDaemon, StreamDaemonConfig};
use runtime::GlibBridge;
use session::SessionManager;

#[derive(Parser, Debug)]
#[command(name = "appmage-streamd")]
#[command(author = "AppMageOS Platform Team")]
#[command(version = "0.1.0")]
#[command(about = "Unified Remote Streaming Media Engine for AppMageOS", long_about = None)]
struct Cli {
    /// Run as user-scoped instance for desktop and private sessions
    #[arg(long, default_value_t = true)]
    user: bool,

    /// Run as system/device-scoped instance for VM and infrastructure sources
    #[arg(long)]
    system: bool,

    /// Override the local StreamControl Unix domain socket path
    #[arg(long)]
    socket_path: Option<PathBuf>,

    /// Session ID to run in migration adapter mode
    #[arg(long)]
    session_id: Option<String>,

    /// Path to remote session descriptor file
    #[arg(long)]
    descriptor: Option<PathBuf>,

    /// Print the kinds of session this worker can serve and exit
    #[arg(long)]
    session_modes: bool,

    /// Run the screen-share portal that asks the person first (see capture_portal.rs)
    #[arg(long)]
    capture_portal: bool,

    /// Record to this MP4 file instead of running the daemon (see record.rs)
    #[arg(long)]
    record_out: Option<PathBuf>,
    /// screen | screen:<output> | window:<identifier> | camera:/dev/videoN | camera:pw:<node> | none
    #[arg(long, default_value = "screen")]
    record_video: String,
    /// Audio track, repeatable: desktop | mic | mic:<source name>
    #[arg(long)]
    record_audio: Vec<String>,
    /// hidden | embedded | metadata
    #[arg(long, default_value = "hidden")]
    record_cursor: String,
    #[arg(long, default_value_t = 60)]
    record_fps: u32,
    /// Video bitrate in kbit/s (0 = 24000)
    #[arg(long, default_value_t = 0)]
    record_bitrate_kbps: u32,
    /// Logical region of the output to keep: x,y,width,height
    #[arg(long)]
    record_crop: Option<String>,
    /// Logical size of the captured output: width,height (scales --record-crop)
    #[arg(long)]
    record_crop_reference: Option<String>,
    /// auto | pipewiresrc | appmage
    #[arg(long, default_value = "auto")]
    record_source: String,
    /// auto | hardware | software
    #[arg(long, default_value = "auto")]
    record_encoder: String,
    #[arg(long)]
    record_max_seconds: Option<f64>,

    /// Say how loud these sources are and record nothing, repeatable: desktop | mic | mic:<source name> (see measure.rs)
    #[arg(long)]
    measure_audio: Vec<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSessionDescriptor {
    session_id: String,
    agent_manager_url: Option<String>,
    signaling_token: Option<String>,
    login_state: Option<String>,
    wayland_display: Option<String>,
    pipewire_node: Option<u32>,
    turn_server: Option<TurnServerDescriptor>,
    runtime_dir: Option<String>,
    mode: Option<String>,
    source_type: Option<String>,
    spice_socket: Option<String>,
    display_target: Option<serde_json::Value>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnServerDescriptor {
    /// Every edge's TURN URL (appmage-mesh-network.md P4-TURN-2, §13.5 F4).
    #[serde(default)]
    urls: Vec<String>,
    /// Every edge's STUN URL.
    #[serde(default)]
    stun: Vec<String>,
    username: Option<String>,
    credential: Option<String>,
}

/// The worker's ICE servers: only what the portal handed out, from appmage-edge (P4-TURN-2).
/// No built-in STUN, no configured TURN, no single-`url` form.
fn ice_servers_from_turn(turn: Option<TurnServerDescriptor>) -> Vec<IceServerConfig> {
    let Some(turn) = turn else { return Vec::new() };
    let stun: Vec<String> = turn.stun.into_iter().filter(|u| u.starts_with("stun:")).collect();
    let urls: Vec<String> = turn.urls.into_iter().filter(|u| u.starts_with("turn:") || u.starts_with("turns:")).collect();
    let mut out = Vec::new();
    if !stun.is_empty() {
        out.push(IceServerConfig { urls: stun, username: None, credential: None });
    }
    if !urls.is_empty() {
        out.push(IceServerConfig { urls, username: turn.username, credential: turn.credential });
    }
    out
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    if cli.session_modes {
        println!("{}", serde_json::json!(SESSION_MODES));
        return Ok(());
    }
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("appmage_streamd=debug,info"));

    // Recording mode keeps stdout for its JSON status lines.
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .init();

    if cli.capture_portal {
        std::process::exit(capture_portal::run());
    }

    let _ = gstreamer::init();

    if !cli.measure_audio.is_empty() {
        std::process::exit(measure::run(cli.measure_audio.clone()).await);
    }

    if let Some(out) = cli.record_out.clone() {
        let parse = |text: &Option<String>, n: usize| -> Result<Option<Vec<f64>>, String> {
            match text {
                None => Ok(None),
                Some(t) => {
                    let v: Vec<f64> = t.split(',').map(|p| p.trim().parse::<f64>())
                        .collect::<Result<_, _>>().map_err(|_| format!("'{}' is not a number list", t))?;
                    if v.len() != n { return Err(format!("'{}' needs {} numbers", t, n)); }
                    Ok(Some(v))
                }
            }
        };
        let (crop, reference) = match (parse(&cli.record_crop, 4), parse(&cli.record_crop_reference, 2)) {
            (Ok(c), Ok(r)) => (c, r),
            (Err(e), _) | (_, Err(e)) => {
                println!("{}", serde_json::json!({"event": "error", "message": e}));
                std::process::exit(2);
            }
        };
        let code = record::run(record::RecordOptions {
            out,
            video: cli.record_video.clone(),
            audio: cli.record_audio.clone(),
            cursor: cli.record_cursor.clone(),
            fps: cli.record_fps.clamp(1, 240),
            bitrate_kbps: cli.record_bitrate_kbps,
            crop: crop.map(|v| [v[0], v[1], v[2], v[3]]),
            crop_reference: reference.map(|v| [v[0], v[1]]),
            source: cli.record_source.clone(),
            encoder: cli.record_encoder.clone(),
            max_seconds: cli.record_max_seconds,
        }).await;
        std::process::exit(code);
    }

    // Check if running in standalone session adapter mode
    if cli.session_id.is_some() || cli.descriptor.is_some() {
        return run_adapter_session(cli).await;
    }

    let scope = if cli.system {
        SecurityScope::System
    } else {
        SecurityScope::User
    };

    let config = StreamDaemonConfig {
        scope,
        socket_path: cli.socket_path,
    };

    let daemon = StreamDaemon::new(config);
    if let Err(e) = daemon.run().await {
        eprintln!("Fatal daemon error: {}", e);
        std::process::exit(1);
    }

    Ok(())
}

async fn run_adapter_session(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    let descriptor_path = if let Some(path) = cli.descriptor {
        path
    } else if let Some(ref sid) = cli.session_id {
        PathBuf::from(format!("/run/appmage/remote-sessions/{}/descriptor.json", sid))
    } else {
        return Err("No session-id or descriptor provided".into());
    };

    info!(descriptor = ?descriptor_path, "Loading session descriptor for adapter mode");
    let content = tokio::fs::read_to_string(&descriptor_path).await?;
    let desc: RemoteSessionDescriptor = serde_json::from_str(&content)?;

    let is_login = desc.login_state.as_deref() == Some("awaiting-credentials");
    let is_spice = desc.source_type.as_deref() == Some("spice")
        || desc.mode.as_deref() == Some("spice")
        || desc.spice_socket.is_some();

    let source_type = if is_spice {
        "spice".to_string()
    } else if is_login {
        "private".to_string()
    } else if desc.mode.as_deref() == Some("input") {
        "input".to_string()
    } else {
        "shadow".to_string()
    };
    let input_only = source_type == "input";

    let base_url = desc.agent_manager_url.as_deref().unwrap_or("http://localhost:4036");
    let ws_base = base_url.replace("https://", "wss://").replace("http://", "ws://");
    let token = desc.signaling_token.as_deref().unwrap_or("");
    let signaling_url = format!("{}/agent/remote-worker/{}", ws_base.trim_end_matches('/'), desc.session_id);

    let streamd_cfg = config::StreamdConfig::load();
    let ice_servers = ice_servers_from_turn(desc.turn_server);

    let initial_display_target = desc.display_target.as_ref().map(|target| DisplayTarget {
        width: target.get("nativeWidth").or_else(|| target.get("width")).or_else(|| target.get("cssWidth"))
            .and_then(|value| value.as_u64()).unwrap_or(1280) as u32,
        height: target.get("nativeHeight").or_else(|| target.get("height")).or_else(|| target.get("cssHeight"))
            .and_then(|value| value.as_u64()).unwrap_or(720) as u32,
        dpr: if target.get("nativeWidth").is_some() { 1.0 } else {
            target.get("dpr").or_else(|| target.get("devicePixelRatio")).and_then(|value| value.as_f64()).unwrap_or(1.0)
        },
    });

    let use_daemon = shares_daemon(&source_type);
    let params = CreateSessionParams {
        session_id: desc.session_id.clone(),
        signaling_url,
        signaling_token: token.to_string(),
        source_type,
        source_config: serde_json::json!({
            "waylandDisplay": desc.wayland_display,
            "pipewireNode": desc.pipewire_node,
            "runtimeDir": desc.runtime_dir,
            "spiceSocket": desc.spice_socket,
            "videoCodec": streamd_cfg.video_codec,
            "videoBitrate": streamd_cfg.video_bitrate,
            "videoFps": streamd_cfg.video_fps,
            "audioBitrate": streamd_cfg.audio_bitrate,
            "audioSink": streamd_cfg.audio_sink,
        }),
        ice_servers,
        requested_capabilities: None,
        display_target: initial_display_target,
    };

    // Determine target Unix domain socket for local StreamControl
    let socket_path = cli.socket_path.unwrap_or_else(|| {
        if std::env::var("XDG_RUNTIME_DIR").is_ok() {
            streamd_cfg.user_socket_path
        } else {
            streamd_cfg.system_socket_path
        }
    });

    // Desktop (shadow) sessions run in this per-session worker, never in the shared daemon: in
    // the daemon only its first desktop capture negotiates; the next session's portal PipeWire
    // stream timed out ("did not negotiate"), the daemon session failed after 8 s and the viewer
    // reached a picture only ~35 s later through a fresh worker (2026-12-08). Here the process
    // owns the portal session and the PipeWire connection, and exiting releases both.

    // Try submitting to persistent daemon via StreamControl IPC first
    if use_daemon && socket_path.exists() {
        info!(socket = ?socket_path, "Attempting connection to persistent appmage-streamd");
        if let Ok(mut stream) = tokio::net::UnixStream::connect(&socket_path).await {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
            let (reader, mut writer) = stream.split();
            let mut lines = BufReader::new(reader).lines();

            let req = ControlRequest::CreateSession(params.clone());
            let req_json = serde_json::to_string(&req)? + "\n";
            writer.write_all(req_json.as_bytes()).await?;
            writer.flush().await?;

            if let Some(line) = lines.next_line().await? {
                let resp: ControlResponse<serde_json::Value> = serde_json::from_str(&line)?;
                if resp.success {
                    info!(sessionId = %desc.session_id, "Session handed off to persistent daemon. Waiting for termination signal.");
                    wait_for_shutdown().await;
                    info!(sessionId = %desc.session_id, "Termination signal received, closing session.");
                    let close_req = ControlRequest::CloseSession(control::protocol::CloseSessionParams {
                        session_id: desc.session_id.clone(),
                        reason: Some("Adapter terminated".to_string()),
                    });
                    let _ = writer.write_all((serde_json::to_string(&close_req)? + "\n").as_bytes()).await;
                    return Ok(());
                } else {
                    error!(sessionId = %desc.session_id, error = ?resp.error, "Persistent daemon rejected session");
                }
            }
        }
    }

    // Fallback: Run session directly in-process
    info!(sessionId = %desc.session_id, "Running session in standalone in-process mode");
    runtime::STANDALONE_SESSION.store(true, std::sync::atomic::Ordering::Relaxed);
    let (bridge, _glib_handle) = GlibBridge::new();
    let manager = SessionManager::new(bridge);
    manager.create_session(params).await?;

    info!(sessionId = %desc.session_id, "Session active. Waiting for termination signal or client disconnect...");
    let sid = desc.session_id.clone();
    let session_dir = descriptor_path.parent().map(PathBuf::from).unwrap_or_default();
    let waits = session::viewer::abandoned_after(desc.mode.as_deref());
    // A shared login screen's desktop goes when its person signs in, and the session goes on with theirs.
    let desktop = std::env::var_os("XDG_RUNTIME_DIR").zip(desc.wayland_display.clone()).map(|(dir, display)| PathBuf::from(dir).join(display)).filter(|_| input_only);
    let abandoned = session::viewer::abandoned(&session::viewer::VIEWER, &session_dir, desktop, waits.unwrap_or_default(), std::time::Duration::from_secs(5), session::viewer::Now::read);
    tokio::select! {
        _ = wait_for_shutdown() => {
            info!(sessionId = %sid, "Shutdown signal (SIGINT/SIGTERM) received");
        }
        _ = manager.wait_session(&sid) => {
            info!(sessionId = %sid, "Remote session closed by client/signaling");
        }
        why = abandoned, if waits.is_some() => {
            info!(sessionId = %sid, "The session is over: {why}");
            runtime::exit_with(session::viewer::SESSION_OVER);
        }
    }
    info!(sessionId = %desc.session_id, "Shutting down session...");
    let closing = runtime::closing(&desc.session_id);
    let _ = manager.close_session(&desc.session_id, Some("process exit".to_string())).await;
    if let Some(deadline) = closing {
        deadline.done();
    }
    if runtime::exit_status() != 0 { std::process::exit(runtime::exit_status()); }

    Ok(())
}

async fn wait_for_shutdown() {
    #[cfg(unix)]
    {
        let mut sigterm = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(s) => Some(s),
            Err(e) => {
                tracing::warn!("Failed to install SIGTERM handler: {}", e);
                None
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut st) = sigterm {
                    st.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// The kinds of session a per-session worker serves; "vm" is the shared daemon's.
const SESSION_MODES: [&str; 4] = ["shadow", "virtual", "vm", "input"];

/// Whether a session of this source type is handed to the shared per-user daemon. Desktop
/// captures (shadow) and input-only sessions keep their own worker process; see run_adapter_session.
fn shares_daemon(source_type: &str) -> bool {
    !matches!(source_type, "shadow" | "input")
}

#[cfg(test)]
mod ice_tests {
    use super::{ice_servers_from_turn, TurnServerDescriptor};

    #[test]
    fn worker_ice_is_the_portals_edges_only() {
        let turn: TurnServerDescriptor = serde_json::from_value(serde_json::json!({
            "urls": ["turn:e1.edge.test:3478", "turn:e2.edge.test:3478"],
            "stun": ["stun:e1.edge.test:3478"],
            "username": "1:sub-1:s-1:k1", "credential": "c"
        })).unwrap();
        let ice = ice_servers_from_turn(Some(turn));
        assert_eq!(ice.len(), 2);
        assert_eq!(ice[0].urls, vec!["stun:e1.edge.test:3478"]);
        assert_eq!(ice[1].urls, vec!["turn:e1.edge.test:3478", "turn:e2.edge.test:3478"]);
        assert_eq!(ice[1].username.as_deref(), Some("1:sub-1:s-1:k1"));
    }

    #[test]
    fn no_default_and_no_single_url_form() {
        assert!(ice_servers_from_turn(None).is_empty());
        let old: TurnServerDescriptor = serde_json::from_value(serde_json::json!({
            "url": "turn:old.test:3478", "username": "u", "credential": "c"
        })).unwrap();
        assert!(ice_servers_from_turn(Some(old)).is_empty());
    }
}

#[cfg(test)]
mod adapter_tests {
    use super::shares_daemon;

    #[test]
    fn desktop_captures_keep_their_own_worker() {
        assert!(!shares_daemon("shadow"));
        assert!(!shares_daemon("input"));
        assert!(shares_daemon("spice"));
        assert!(shares_daemon("private"));
    }
}
