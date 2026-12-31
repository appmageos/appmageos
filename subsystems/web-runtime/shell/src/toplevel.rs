use nix::poll::{poll, PollFd, PollFlags};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::UnixListener;
use tokio::sync::broadcast;
use wayland_client::protocol::{wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, Proxy, QueueHandle, WEnum, delegate_noop};
use wayland_protocols_wlr::foreign_toplevel::v1::client::{
    zwlr_foreign_toplevel_handle_v1::{self, ZwlrForeignToplevelHandleV1},
    zwlr_foreign_toplevel_manager_v1::{self, ZwlrForeignToplevelManagerV1},
};

/// In the session's runtime folder, where only this account gets in. Its one client is the session server
/// (WindowBridge.js). Window titles and actions are never on a network port: any account can open one.
const BRIDGE_SOCKET: &str = "appmage-windows.sock";

static STARTED: OnceLock<()> = OnceLock::new();

#[derive(Clone, Debug, Default, Serialize)]
pub struct ToplevelInfo {
    pub id: String,
    pub incarnation: String,
    /// Creation order within this shell session (1, 2, ...). Handle ids are reused after a window closes, so they
    /// are not creation order; this pairs windows with the compositor's views, whose ids only increase.
    pub sequence: u64,
    pub app_id: Option<String>,
    pub title: Option<String>,
    pub active: bool,
    pub minimized: bool,
    pub maximized: bool,
    pub fullscreen: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ToplevelAction {
    id: String,
    action: String,
    #[serde(default, rename = "expectedIncarnation")]
    expected_incarnation: Option<String>,
}

fn valid_action(action: &ToplevelAction) -> bool {
    !action.id.is_empty() && action.id.len() <= 256
        && action.expected_incarnation.as_ref().is_none_or(|value| !value.is_empty() && value.len() <= 128)
        && matches!(action.action.as_str(),
        "activate" | "focus" | "restore" | "minimize" | "unminimize" |
        "maximize" | "unmaximize" | "toggle-maximize" | "fullscreen" |
        "unfullscreen" | "close")
}

fn check_incarnation(expected: Option<&str>, actual: &str) -> Result<(), &'static str> {
    if expected.is_some_and(|value| value != actual) { Err("STALE_TARGET") } else { Ok(()) }
}

#[cfg(test)]
mod action_validation_tests {
    use super::*;

    async fn bridge_response(reply_code: Option<&'static str>, disconnected: bool) -> String {
        let (command_tx, command_rx) = mpsc::channel();
        let worker = if disconnected {
            drop(command_rx);
            None
        } else {
            Some(tokio::task::spawn_blocking(move || {
                let command: ToplevelCommand = command_rx.recv().expect("test command");
                if let Some(code) = reply_code { let _ = command.reply.send(Err(code)); }
                else { std::thread::sleep(Duration::from_millis(550)); }
            }))
        };
        let (mut client, stream) = tokio::io::duplex(16 * 1024);
        let server = tokio::spawn(async move {
            let (push_tx, _) = broadcast::channel(1);
            handle_http_request(stream, Arc::new(Mutex::new(HashMap::new())), push_tx, command_tx).await.expect("test response");
        });
        let body = r#"{"id":"window","action":"close","expectedIncarnation":"old"}"#;
        client.write_all(format!("POST /action HTTP/1.1\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).as_bytes()).await.expect("test write");
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), client.read_to_end(&mut response)).await.expect("bounded test response").expect("test read");
        server.await.expect("server task");
        if let Some(worker) = worker { worker.await.expect("worker task"); }
        String::from_utf8(response).expect("test UTF-8")
    }

    #[tokio::test]
    async fn http_reports_native_failures_and_queue_disconnection() {
        let stale = bridge_response(Some("STALE_TARGET"), false).await;
        assert!(stale.starts_with("HTTP/1.1 409"));
        assert!(stale.contains("STALE_TARGET"));
        assert!(!stale.contains("\"ok\":true"));
        let disconnected = bridge_response(None, true).await;
        assert!(disconnected.starts_with("HTTP/1.1 503"));
        assert!(disconnected.contains("BRIDGE_UNAVAILABLE"));
    }

    #[tokio::test]
    async fn only_this_account_reaches_the_bridge_and_a_restarted_shell_takes_it_over() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("windows-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).expect("folder");
        let path = folder.join(BRIDGE_SOCKET);
        let _before = listen(&path).expect("first shell");
        let now = listen(&path).expect("a shell started while the one before still runs");
        assert_eq!(std::fs::metadata(&path).expect("socket").permissions().mode() & 0o777, 0o600);
        let (client, server) = tokio::join!(tokio::net::UnixStream::connect(&path), now.accept());
        assert!(client.is_ok());
        assert!(own_account(&server.expect("accepted").0));
        std::fs::remove_dir_all(&folder).expect("clean up");
    }

    #[tokio::test]
    async fn http_timeout_does_not_claim_execution_failure_or_success() {
        let response = bridge_response(None, false).await;
        assert!(response.starts_with("HTTP/1.1 503"));
        assert!(response.contains("ACTION_TIMEOUT"));
        assert!(response.contains("\"outcome\":\"unknown\""));
    }

    #[test]
    fn replaced_native_handle_rejects_the_prior_lock() {
        assert_eq!(check_incarnation(Some("old"), "new"), Err("STALE_TARGET"));
        assert_eq!(check_incarnation(Some("current"), "current"), Ok(()));
        assert_eq!(check_incarnation(None, "current"), Ok(()));
    }

    #[test]
    fn bounds_and_supported_actions_are_explicit() {
        for action in ["activate", "focus", "restore", "minimize", "unminimize", "maximize",
            "unmaximize", "toggle-maximize", "fullscreen", "unfullscreen", "close"] {
            assert!(valid_action(&ToplevelAction { id: "window".into(), action: action.into(), expected_incarnation: None }));
        }
        assert!(!valid_action(&ToplevelAction { id: "".into(), action: "close".into(), expected_incarnation: None }));
        assert!(!valid_action(&ToplevelAction { id: "x".repeat(257), action: "close".into(), expected_incarnation: None }));
        assert!(!valid_action(&ToplevelAction { id: "window".into(), action: "arbitrary".into(), expected_incarnation: None }));
        assert!(serde_json::from_str::<ToplevelAction>(r#"{"id":"window","action":"close","extra":true}"#).is_err());
    }
}

#[derive(Debug)]
struct ToplevelCommand {
    id: String,
    action: String,
    expected_incarnation: Option<String>,
    deadline: Instant,
    reply: tokio::sync::oneshot::Sender<Result<(), &'static str>>,
}

#[derive(Clone, Debug)]
struct ToplevelRecord {
    proxy: ZwlrForeignToplevelHandleV1,
    info: ToplevelInfo,
}

struct WaylandState {
    windows: Arc<Mutex<HashMap<String, ToplevelInfo>>>,
    push_tx: broadcast::Sender<Vec<ToplevelInfo>>,
    records: HashMap<String, ToplevelRecord>,
    next_sequence: u64,
    command_rx: mpsc::Receiver<ToplevelCommand>,
    seat: Option<wl_seat::WlSeat>,
    manager: Option<ZwlrForeignToplevelManagerV1>,
}

pub fn start_bridge() {
    if STARTED.set(()).is_err() {
        return;
    }

    let windows = Arc::new(Mutex::new(HashMap::new()));
    let (command_tx, command_rx) = mpsc::channel::<ToplevelCommand>();
    // Push channel for /toplevels/stream subscribers (see DesktopWindowService.js):
    // publish() sends the current snapshot here on every real toplevel change,
    // instead of subscribers polling GET /toplevels on a timer. Capacity 16 is
    // generous headroom for bursts (e.g. several windows changing at once) --
    // a lagging subscriber just misses old snapshots and catches up on the
    // next one, since each snapshot is already the full authoritative state.
    let (push_tx, _) = broadcast::channel::<Vec<ToplevelInfo>>(16);

    start_wayland_listener(windows.clone(), push_tx.clone(), command_rx);
    tokio::spawn(start_http_bridge(windows, push_tx, command_tx));
}

fn start_wayland_listener(
    windows: Arc<Mutex<HashMap<String, ToplevelInfo>>>,
    push_tx: broadcast::Sender<Vec<ToplevelInfo>>,
    command_rx: mpsc::Receiver<ToplevelCommand>,
) {
    std::thread::spawn(move || {
        let Ok(conn) = Connection::connect_to_env() else {
            eprintln!("ToplevelManager: no Wayland connection available");
            return;
        };

        let mut event_queue = conn.new_event_queue::<WaylandState>();
        let qh = event_queue.handle();
        conn.display().get_registry(&qh, ());

        let mut state = WaylandState {
            windows,
            push_tx,
            records: HashMap::new(),
            next_sequence: 0,
            command_rx,
            seat: None,
            manager: None,
        };

        // Previously: event_queue.roundtrip() + sleep(100ms) in a tight loop
        // -- a real, unconditional wl_display.sync() round trip 10x/second,
        // forever, from shell startup, regardless of session activity.
        // Confirmed live 2026-08-23 via WAYLAND_DEBUG tracing): this was the exact, only thing producing a
        // wl_display.sync -> callback.done -> delete_id triple at a steady
        // 100ms period, present in every reproduction of the sustained
        // ~100% Wayfire CPU regression regardless of which panels/plugins/
        // JS code were active (this thread runs unconditionally whenever
        // the shell starts in Desktop mode, before any page even loads).
        // Fixed by blocking on the actual Wayland socket fd instead of
        // polling on a fixed interval -- the thread now truly parks at
        // idle and only wakes for real Wayland activity.
        loop {
            state.drain_commands();

            if let Err(err) = event_queue.dispatch_pending(&mut state) {
                eprintln!("ToplevelManager: Wayland dispatch failed: {err}");
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }

            if let Err(err) = event_queue.flush() {
                eprintln!("ToplevelManager: Wayland flush failed: {err}");
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }

            match event_queue.prepare_read() {
                Some(guard) => {
                    let mut poll_fds = [PollFd::new(&conn, PollFlags::POLLIN)];
                    let _ = poll(&mut poll_fds, 200);
                    if let Err(err) = guard.read() {
                        match err {
                            wayland_client::backend::WaylandError::Io(io_err) => {
                                if io_err.kind() != std::io::ErrorKind::WouldBlock {
                                    eprintln!("ToplevelManager: Wayland read io error: {io_err}");
                                }
                            }
                            _ => {
                                eprintln!("ToplevelManager: Wayland read failed: {err}");
                            }
                        }
                    }
                }
                None => {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    });
}

impl WaylandState {
    fn publish(&self) {
        let mut snapshot: Vec<ToplevelInfo> =
            self.records.values().map(|record| record.info.clone()).collect();
        snapshot.sort_by(|a, b| a.id.cmp(&b.id));

        if let Ok(mut shared) = self.windows.lock() {
            shared.clear();
            for info in &snapshot {
                shared.insert(info.id.clone(), info.clone());
            }
        }

        // No receivers yet (nothing has connected to /toplevels/stream) is
        // the expected common case, not an error -- broadcast::Sender::send
        // only fails when the channel has zero subscribers, which is fine
        // here since GET /toplevels still serves on-demand queries.
        let _ = self.push_tx.send(snapshot);
    }

    fn drain_commands(&mut self) {
        while let Ok(command) = self.command_rx.try_recv() {
            if command.reply.is_closed() || Instant::now() >= command.deadline {
                let _ = command.reply.send(Err("ACTION_EXPIRED"));
                continue;
            }
            let Some(record) = self.records.get(&command.id) else {
                let _ = command.reply.send(Err("TARGET_NOT_FOUND"));
                continue;
            };
            if let Err(code) = check_incarnation(command.expected_incarnation.as_deref(), &record.info.incarnation) {
                let _ = command.reply.send(Err(code));
                continue;
            }
            if matches!(command.action.as_str(), "activate" | "focus" | "restore") && self.seat.is_none() {
                let _ = command.reply.send(Err("TARGET_NOT_READY"));
                continue;
            }

            match command.action.as_str() {
                "activate" | "focus" | "restore" => {
                    record.proxy.unset_minimized();
                    if let Some(seat) = &self.seat {
                        record.proxy.activate(seat);
                    }
                }
                "minimize" => record.proxy.set_minimized(),
                "unminimize" => record.proxy.unset_minimized(),
                "maximize" => record.proxy.set_maximized(),
                "unmaximize" => record.proxy.unset_maximized(),
                "toggle-maximize" => {
                    if record.info.maximized {
                        record.proxy.unset_maximized();
                    } else {
                        record.proxy.set_maximized();
                    }
                }
                "fullscreen" => record.proxy.set_fullscreen(None),
                "unfullscreen" => record.proxy.unset_fullscreen(),
                "close" => record.proxy.close(),
                _ => {}
            }
            if matches!(command.action.as_str(), "activate" | "focus" | "restore" | "unminimize") {
                crate::desktop_keys::window_raised();
            }
            let _ = command.reply.send(Ok(()));
        }
    }

    fn update_info<F>(&mut self, handle: &ZwlrForeignToplevelHandleV1, update: F)
    where
        F: FnOnce(&mut ToplevelInfo),
    {
        let id = handle.id().to_string();
        if !self.records.contains_key(&id) {
            self.next_sequence += 1;
        }
        let sequence = self.next_sequence;
        let record = self
            .records
            .entry(id.clone())
            .or_insert_with(|| ToplevelRecord {
                proxy: handle.clone(),
                info: ToplevelInfo {
                    id,
                    incarnation: uuid::Uuid::new_v4().to_string(),
                    sequence,
                    ..ToplevelInfo::default()
                },
            });
        let was_active = record.info.active;
        update(&mut record.info);
        if record.info.active && !was_active {
            crate::desktop_keys::window_active();
        }
    }
}

impl Dispatch<wl_registry::WlRegistry, ()> for WaylandState {
    fn event(
        state: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let wl_registry::Event::Global {
            name,
            interface,
            version,
        } = event
        else {
            return;
        };

        match interface.as_str() {
            "wl_seat" if state.seat.is_none() => {
                state.seat =
                    Some(registry.bind::<wl_seat::WlSeat, _, _>(name, version.min(7), qh, ()));
            }
            "zwlr_foreign_toplevel_manager_v1" if state.manager.is_none() => {
                let bind_version = version.clamp(1, 3);
                state.manager = Some(registry.bind::<ZwlrForeignToplevelManagerV1, _, _>(
                    name,
                    bind_version,
                    qh,
                    (),
                ));
                println!("ToplevelManager: bound zwlr_foreign_toplevel_manager_v1 v{bind_version}");
            }
            _ => {}
        }
    }
}

delegate_noop!(WaylandState: ignore wl_seat::WlSeat);

impl Dispatch<ZwlrForeignToplevelManagerV1, ()> for WaylandState {
    fn event(
        state: &mut Self,
        _: &ZwlrForeignToplevelManagerV1,
        event: zwlr_foreign_toplevel_manager_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            zwlr_foreign_toplevel_manager_v1::Event::Toplevel { toplevel } => {
                let id = toplevel.id().to_string();
                if !state.records.contains_key(&id) {
                    state.next_sequence += 1;
                }
                let sequence = state.next_sequence;
                state
                    .records
                    .entry(id.clone())
                    .or_insert_with(|| ToplevelRecord {
                        proxy: toplevel,
                        info: ToplevelInfo {
                            id,
                            incarnation: uuid::Uuid::new_v4().to_string(),
                            sequence,
                            ..ToplevelInfo::default()
                        },
                    });
                state.publish();
            }
            zwlr_foreign_toplevel_manager_v1::Event::Finished => {
                eprintln!("ToplevelManager: compositor finished toplevel stream");
            }
            _ => {}
        }
    }

    fn event_created_child(
        _opcode: u16,
        qh: &QueueHandle<Self>,
    ) -> std::sync::Arc<dyn wayland_client::backend::ObjectData> {
        qh.make_data::<ZwlrForeignToplevelHandleV1, ()>(())
    }
}

impl Dispatch<ZwlrForeignToplevelHandleV1, ()> for WaylandState {
    fn event(
        state: &mut Self,
        handle: &ZwlrForeignToplevelHandleV1,
        event: zwlr_foreign_toplevel_handle_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            zwlr_foreign_toplevel_handle_v1::Event::Title { title } => {
                state.update_info(handle, |info| info.title = Some(title));
            }
            zwlr_foreign_toplevel_handle_v1::Event::AppId { app_id } => {
                state.update_info(handle, |info| info.app_id = Some(app_id));
            }
            zwlr_foreign_toplevel_handle_v1::Event::State { state: raw_state } => {
                state.update_info(handle, |info| {
                    info.active = false;
                    info.minimized = false;
                    info.maximized = false;
                    info.fullscreen = false;

                    for value in decode_state_values(&raw_state) {
                        match value {
                            zwlr_foreign_toplevel_handle_v1::State::Maximized => {
                                info.maximized = true
                            }
                            zwlr_foreign_toplevel_handle_v1::State::Minimized => {
                                info.minimized = true
                            }
                            zwlr_foreign_toplevel_handle_v1::State::Activated => info.active = true,
                            zwlr_foreign_toplevel_handle_v1::State::Fullscreen => {
                                info.fullscreen = true
                            }
                            _ => {}
                        }
                    }
                });
            }
            zwlr_foreign_toplevel_handle_v1::Event::Done => state.publish(),
            zwlr_foreign_toplevel_handle_v1::Event::Closed => {
                let id = handle.id().to_string();
                state.records.remove(&id);
                state.publish();
                handle.destroy();
            }
            _ => {}
        }
    }
}

fn decode_state_values(raw_state: &[u8]) -> Vec<zwlr_foreign_toplevel_handle_v1::State> {
    raw_state
        .chunks_exact(4)
        .filter_map(|chunk| {
            let value = u32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            match WEnum::<zwlr_foreign_toplevel_handle_v1::State>::from(value) {
                WEnum::Value(state) => Some(state),
                WEnum::Unknown(_) => None,
            }
        })
        .collect()
}

/// A shell that starts while the one before still runs takes the name over: the session server connects again.
fn listen(path: &std::path::Path) -> std::io::Result<UnixListener> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::remove_file(path) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
        _ => {}
    }
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

fn own_account(stream: &tokio::net::UnixStream) -> bool {
    stream.peer_cred().is_ok_and(|peer| peer.uid() == nix::unistd::Uid::current().as_raw())
}

async fn start_http_bridge(
    windows: Arc<Mutex<HashMap<String, ToplevelInfo>>>,
    push_tx: broadcast::Sender<Vec<ToplevelInfo>>,
    command_tx: mpsc::Sender<ToplevelCommand>,
) {
    let Ok(runtime) = std::env::var("XDG_RUNTIME_DIR") else {
        eprintln!("ToplevelManager: no runtime folder, so no window bridge");
        return;
    };
    let path = std::path::Path::new(&runtime).join(BRIDGE_SOCKET);
    let listener = match listen(&path) {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("ToplevelManager: no window bridge at {}: {err}", path.display());
            return;
        }
    };

    loop {
        match listener.accept().await {
            Ok((stream, _)) if !own_account(&stream) => eprintln!("ToplevelManager: another account is refused"),
            Ok((stream, _)) => {
                let windows = windows.clone();
                let push_tx = push_tx.clone();
                let command_tx = command_tx.clone();
                tokio::spawn(async move {
                    if let Err(err) = handle_http_request(stream, windows, push_tx, command_tx).await {
                        eprintln!("ToplevelManager: http bridge request failed: {err}");
                    }
                });
            }
            Err(err) => eprintln!("ToplevelManager: bridge accept failed: {err}"),
        }
    }
}

async fn handle_http_request(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    windows: Arc<Mutex<HashMap<String, ToplevelInfo>>>,
    push_tx: broadcast::Sender<Vec<ToplevelInfo>>,
    command_tx: mpsc::Sender<ToplevelCommand>,
) -> std::io::Result<()> {
    let mut buffer = vec![0_u8; 8192];
    let read = stream.read(&mut buffer).await?;
    if read == 0 {
        return Ok(());
    }

    let request = String::from_utf8_lossy(&buffer[..read]);
    let mut lines = request.lines();
    let first_line = lines.next().unwrap_or_default();
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let path = parts.next().unwrap_or_default();
    let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();

    match (method, path) {
        ("GET", "/health") => {
            write_json(&mut stream, 200, &serde_json::json!({ "ok": true })).await
        }
        ("GET", "/toplevels") => {
            let mut snapshot = windows
                .lock()
                .map(|items| items.values().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            snapshot.sort_by(|a, b| a.id.cmp(&b.id));
            write_json(&mut stream, 200, &snapshot).await
        }
        ("GET", "/toplevels/stream") => {
            // Push connection: DesktopWindowService.js opens this once and
            // stays connected instead of polling GET /toplevels on a timer
            // (confirmed live 2026-08-23 that the previous 250ms poll was
            // the dominant driver of that process's idle CPU). No HTTP response is
            // ever sent on this connection; after the request line above is
            // consumed, it switches straight to raw framed messages (4-byte
            // little-endian length prefix + JSON, matching
            // AppMageCompositorService.js's own wire format for its Wayfire
            // IPC connection) -- first the current snapshot immediately,
            // then a new one every time publish() actually runs. The loop
            // exits (dropping the connection) the moment a write fails,
            // which is the normal, expected way this ends when the client
            // disconnects.
            let mut rx = push_tx.subscribe();
            let initial = windows
                .lock()
                .map(|items| items.values().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            if write_framed(&mut stream, &initial).await.is_err() {
                return Ok(());
            }
            loop {
                match rx.recv().await {
                    Ok(snapshot) => {
                        if write_framed(&mut stream, &snapshot).await.is_err() {
                            return Ok(());
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
        }
        // The compositor brought a window forward for the session server.
        ("POST", "/raised") => {
            crate::desktop_keys::window_raised();
            write_json(&mut stream, 200, &serde_json::json!({ "ok": true })).await
        }
        ("POST", "/action") => {
            let action: Result<ToplevelAction, _> = serde_json::from_str(body);
            match action {
                Ok(action) if valid_action(&action) => {
                    let (reply, receiver) = tokio::sync::oneshot::channel();
                    if command_tx.send(ToplevelCommand {
                        id: action.id,
                        action: action.action,
                        expected_incarnation: action.expected_incarnation,
                        deadline: Instant::now() + Duration::from_millis(400),
                        reply,
                    }).is_err() {
                        return write_json(&mut stream, 503, &serde_json::json!({ "ok": false, "code": "BRIDGE_UNAVAILABLE" })).await;
                    }
                    match tokio::time::timeout(Duration::from_millis(450), receiver).await {
                        Ok(Ok(Ok(()))) => write_json(&mut stream, 200, &serde_json::json!({ "ok": true, "phase": "dispatched", "verified": false })).await,
                        Ok(Ok(Err(code))) => write_json(&mut stream, 409, &serde_json::json!({ "ok": false, "code": code })).await,
                        _ => write_json(&mut stream, 503, &serde_json::json!({ "ok": false, "code": "ACTION_TIMEOUT", "outcome": "unknown" })).await,
                    }
                }
                Ok(_) => write_json(&mut stream, 400, &serde_json::json!({ "ok": false, "code": "INVALID_ACTION" })).await,
                Err(err) => {
                    write_json(
                        &mut stream,
                        400,
                        &serde_json::json!({ "ok": false, "error": err.to_string() }),
                    )
                    .await
                }
            }
        }
        _ => {
            write_json(
                &mut stream,
                404,
                &serde_json::json!({ "ok": false, "error": "not found" }),
            )
            .await
        }
    }
}

async fn write_json<T: Serialize>(
    stream: &mut (impl AsyncWrite + Unpin),
    status: u16,
    value: &T,
) -> std::io::Result<()> {
    let body = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    let status_text = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        404 => "Not Found",
        409 => "Conflict",
        503 => "Service Unavailable",
        _ => "OK",
    };
    let response = format!(
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await
}

async fn write_framed<T: Serialize>(stream: &mut (impl AsyncWrite + Unpin), value: &T) -> std::io::Result<()> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"[]".to_vec());
    let len = (body.len() as u32).to_le_bytes();
    stream.write_all(&len).await?;
    stream.write_all(&body).await
}
