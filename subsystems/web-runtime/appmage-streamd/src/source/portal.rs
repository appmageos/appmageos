use std::collections::{HashMap, VecDeque};
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use gio::prelude::*;
use gio::UnixFDList;
use glib::variant::ObjectPath;
use glib::ControlFlow;
use tracing::{debug, info, warn};

use crate::capture_portal;

const PORTAL_BUS: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const SCREENCAST_IFACE: &str = "org.freedesktop.portal.ScreenCast";
const REQUEST_IFACE: &str = "org.freedesktop.portal.Request";
const SESSION_IFACE: &str = "org.freedesktop.portal.Session";

pub struct PortalStream {
    pub session_handle: String,
    pub pipewire_fd: RawFd,
    pub pipewire_node: u32,
    pub dbus_conn: gio::DBusConnection,
}

pub struct PortalScreenCast;

/// ScreenCast source types and cursor modes (org.freedesktop.portal.ScreenCast).
pub const SOURCE_MONITOR: u32 = 1;
pub const SOURCE_WINDOW: u32 = 2;
pub const CURSOR_HIDDEN: u32 = 1;
pub const CURSOR_EMBEDDED: u32 = 2;
pub const CURSOR_METADATA: u32 = 4;

/// What the next captures of this process should show, oldest first.
static TARGETS: Mutex<VecDeque<serde_json::Value>> = Mutex::new(VecDeque::new());

/// Says what the next portal session of this process should share: `{"type":"window","identifier":…}` or
/// `{"type":"output","name":…}`. Without it: the main monitor.
pub fn queue_capture_target(target: &serde_json::Value) -> Result<(), String> {
    TARGETS.lock().map_err(|e| e.to_string())?.push_back(target.clone());
    Ok(())
}

/// Tells the source chooser (`/usr/lib/appmage/appmage-capture-chooser`) what to share, for as long as this lives. The
/// chooser takes the word of a process that runs our program file and of nobody else, so this is a socket, whose
/// owner the kernel names, and not a file, which any program could write.
///
/// One capture of the account at a time makes an offer: the chooser doesn't know for which capture it runs, so with two
/// of them each could get the other's monitor.
struct Offer {
    path: std::path::PathBuf,
    over: Arc<AtomicBool>,
    _turn: Option<std::fs::File>,
}

/// Waits for the captures that are being opened now, but not for ever: one that hangs must not hold up the others.
fn my_turn(folder: &std::path::Path) -> Option<std::fs::File> {
    use std::os::fd::AsRawFd;
    let file = std::fs::OpenOptions::new().create(true).append(true).open(folder.join("turn")).ok()?;
    let limit = std::time::Instant::now() + std::time::Duration::from_secs(8);
    while unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if std::time::Instant::now() > limit {
            warn!("Another capture has been opening for a long time; not waiting for it");
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Some(file)
}

impl Offer {
    fn new(target: &serde_json::Value) -> Result<Self, String> {
        use std::io::Write;
        use std::os::unix::fs::DirBuilderExt;
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let runtime = std::env::var_os("XDG_RUNTIME_DIR").ok_or("XDG_RUNTIME_DIR is not set")?;
        let dir = std::path::Path::new(&runtime).join("appmage").join("capture-offers");
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)
            .map_err(|e| format!("cannot create {}: {}", dir.display(), e))?;
        let turn = my_turn(&dir);
        let path = dir.join(format!("{}-{}.sock", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_file(&path);
        let listener = std::os::unix::net::UnixListener::bind(&path).map_err(|e| format!("cannot open {}: {}", path.display(), e))?;
        let over = Arc::new(AtomicBool::new(false));
        let (line, done) = (format!("{target}\n"), over.clone());
        std::thread::spawn(move || {
            for chooser in listener.incoming() {
                if done.load(Ordering::Relaxed) { break; }
                if let Ok(mut chooser) = chooser { let _ = chooser.write_all(line.as_bytes()); }
            }
        });
        Ok(Self { path, over, _turn: turn })
    }
}

impl Drop for Offer {
    fn drop(&mut self) {
        self.over.store(true, Ordering::Relaxed);
        let _ = std::os::unix::net::UnixStream::connect(&self.path); // wakes the thread
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Sessions opened with the wlr backend itself; only it can close them.
const DIRECT_SESSION: &str = "/org/appmage/capture/session/";

impl PortalScreenCast {
    /// Acquires a new ScreenCast stream session from org.freedesktop.portal.ScreenCast,
    /// choosing the source types (`SOURCE_MONITOR`, `SOURCE_WINDOW` or both) and the
    /// cursor mode. Every caller states its cursor mode: a hidden-cursor default left
    /// remote desktops on hardware-cursor machines with no pointer (2026-12-15). Which monitor or window is shared is decided by the
    /// AppMageOS chooser from what was queued with `queue_capture_target`.
    ///
    /// The portal asks the person before any other program gets the screen (`capture_portal.rs`). Our own captures must
    /// not depend on that: when it doesn't answer, or the portal fails, the wlr backend is asked directly.
    pub fn create_stream_with(source_types: u32, cursor_mode: u32) -> Result<PortalStream, String> {
        let conn = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE)
            .map_err(|e| format!("Failed to connect to session D-Bus: {}", e))?;
        let target = TARGETS.lock().map_err(|e| e.to_string())?.pop_front().unwrap_or_else(|| serde_json::json!({ "type": "output" }));
        let _offer = Offer::new(&target)?;
        let refused = if Self::question_runs(&conn) {
            match Self::portal_stream(&conn, source_types, cursor_mode) {
                Ok(stream) => return Ok(stream),
                Err(error) => error,
            }
        } else {
            "the screen-share question does not run".to_string()
        };
        warn!(error = %refused, "Capturing without the portal");
        Self::direct_stream(&conn, source_types, cursor_mode).map_err(|error| format!("{refused}; without the portal: {error}"))
    }

    /// Starts the portal's question when it isn't running, and waits for it a moment.
    fn question_runs(conn: &gio::DBusConnection) -> bool {
        conn.call_sync(Some(capture_portal::BUS), PORTAL_PATH, "org.freedesktop.DBus.Properties", "Get",
            Some(&(capture_portal::SCREENCAST, "version").to_variant()), None, gio::DBusCallFlags::NONE, 3000, gio::Cancellable::NONE).is_ok()
    }

    fn direct_stream(conn: &gio::DBusConnection, source_types: u32, cursor_mode: u32) -> Result<PortalStream, String> {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let id = format!("p{}_{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed));
        let object = |text: String| ObjectPath::try_from(text).map_err(|e| e.to_string());
        let (session, handle) = (object(format!("{DIRECT_SESSION}{id}"))?, object(format!("/org/appmage/capture/request/{id}"))?);
        let call = |method: &str, parameters: glib::Variant| -> Result<glib::Variant, String> {
            let reply = conn.call_sync(Some(capture_portal::WLR_BUS), PORTAL_PATH, capture_portal::SCREENCAST, method, Some(&parameters),
                None, gio::DBusCallFlags::NONE, 10000, gio::Cancellable::NONE).map_err(|e| format!("{method}: {e}"))?;
            match reply.child_value(0).get::<u32>() {
                Some(0) => Ok(reply.child_value(1)),
                code => Err(format!("{method} answered {code:?}")),
            }
        };
        let none = HashMap::<String, glib::Variant>::new;
        call("CreateSession", (handle.clone(), session.clone(), "", none()).to_variant())?;
        let stream = (|| {
            let options: HashMap<String, glib::Variant> = [
                ("types".to_string(), source_types.to_variant()),
                ("multiple".to_string(), false.to_variant()),
                ("cursor_mode".to_string(), cursor_mode.to_variant()),
            ].into();
            call("SelectSources", (handle.clone(), session.clone(), "", options).to_variant())?;
            let results = call("Start", (handle.clone(), session.clone(), "", "", none()).to_variant())?;
            let results: HashMap<String, glib::Variant> = results.get().unwrap_or_default();
            let (node, serial) = Self::parse_streams(results.get("streams").ok_or("no streams")?)?;
            // What the portal's OpenPipeWireRemote gives: a connection to PipeWire.
            let runtime = std::env::var_os("PIPEWIRE_RUNTIME_DIR").or_else(|| std::env::var_os("XDG_RUNTIME_DIR")).unwrap_or_default();
            let remote = std::path::Path::new(&runtime).join(std::env::var_os("PIPEWIRE_REMOTE").unwrap_or_else(|| "pipewire-0".into()));
            let socket = std::os::unix::net::UnixStream::connect(&remote).map_err(|e| format!("{}: {e}", remote.display()))?;
            Ok(PortalStream {
                session_handle: session.to_string(),
                pipewire_fd: std::os::fd::IntoRawFd::into_raw_fd(socket),
                pipewire_node: serial.unwrap_or(node),
                dbus_conn: conn.clone(),
            })
        })();
        if stream.is_err() { let _ = Self::close_session(session.as_str()); }
        stream
    }

    fn portal_stream(conn: &gio::DBusConnection, source_types: u32, cursor_mode: u32) -> Result<PortalStream, String> {

        let token = format!(
            "appmage_{:x}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        );

        info!("Requesting ScreenCast portal session");

        // 1. CreateSession
        let mut create_opts = HashMap::<String, glib::Variant>::new();
        create_opts.insert("handle_token".to_string(), format!("{}_create", token).to_variant());
        create_opts.insert("session_handle_token".to_string(), format!("{}_session", token).to_variant());

        let create_params = (create_opts,).to_variant();
        let create_results = Self::dbus_request(conn, "CreateSession", &create_params)?;

        let session_handle = create_results
            .get("session_handle")
            .and_then(|v| {
                if let Some(path) = v.get::<ObjectPath>() {
                    Some(path.to_string())
                } else {
                    v.str().map(|s| s.to_string())
                }
            })
            .ok_or_else(|| "Portal CreateSession did not return a session_handle".to_string())?;

        info!("Portal session created handle={}", session_handle);

        Self::portal_started(conn, session_handle.clone(), source_types, cursor_mode, &token)
            .inspect_err(|_| { let _ = Self::close_session(&session_handle); })
    }

    fn portal_started(conn: &gio::DBusConnection, session_handle: String, source_types: u32, cursor_mode: u32, token: &str) -> Result<PortalStream, String> {
        // 2. SelectSources
        let session_obj = ObjectPath::try_from(session_handle.as_str())
            .map_err(|e| format!("Invalid session_handle ObjectPath: {}", e))?;

        let mut select_opts = HashMap::<String, glib::Variant>::new();
        select_opts.insert("handle_token".to_string(), format!("{}_select", token).to_variant());
        select_opts.insert("types".to_string(), source_types.to_variant());
        select_opts.insert("multiple".to_string(), false.to_variant());
        // cursor_mode: 1 = Hidden, 2 = Embedded (painted into frames), 4 = Metadata
        select_opts.insert("cursor_mode".to_string(), cursor_mode.to_variant());

        let select_params = (session_obj.clone(), select_opts).to_variant();
        let _ = Self::dbus_request(conn, "SelectSources", &select_params)?;

        // 3. Start
        let mut start_opts = HashMap::<String, glib::Variant>::new();
        start_opts.insert("handle_token".to_string(), format!("{}_start", token).to_variant());

        let start_params = (session_obj.clone(), "".to_string(), start_opts).to_variant();
        let start_results = Self::dbus_request(conn, "Start", &start_params)?;

        let streams_variant = start_results
            .get("streams")
            .ok_or_else(|| "Portal Start did not return streams in response".to_string())?;

        let (node_id, pipewire_serial) = Self::parse_streams(streams_variant)?;
        let target_node = pipewire_serial.unwrap_or(node_id);

        // 4. OpenPipeWireRemote
        let remote_fd = Self::open_pipewire_remote(conn, &session_handle)?;

        info!(
            sessionHandle = %session_handle,
            nodeId = node_id,
            targetSerial = ?pipewire_serial,
            rawFd = remote_fd,
            "ScreenCast portal stream successfully established"
        );

        Ok(PortalStream {
            session_handle,
            pipewire_fd: remote_fd,
            pipewire_node: target_node,
            dbus_conn: conn.clone(),
        })
    }

    /// Invokes OpenPipeWireRemote on the session handle and extracts the raw Unix file descriptor.
    pub fn open_pipewire_remote(conn: &gio::DBusConnection, session_handle: &str) -> Result<RawFd, String> {
        let fd_list = UnixFDList::new();
        let obj_path = ObjectPath::try_from(session_handle)
            .map_err(|e| format!("Invalid session_handle path: {}", e))?;
        let options = HashMap::<String, glib::Variant>::new();
        let params = (obj_path, options).to_variant();

        let (reply, out_fds) = conn
            .call_with_unix_fd_list_sync(
                Some(PORTAL_BUS),
                PORTAL_PATH,
                SCREENCAST_IFACE,
                "OpenPipeWireRemote",
                Some(&params),
                None,
                gio::DBusCallFlags::NONE,
                5000,
                Some(&fd_list),
                gio::Cancellable::NONE,
            )
            .map_err(|e| format!("OpenPipeWireRemote D-Bus call failed: {}", e))?;

        let out_fd_list = out_fds.ok_or_else(|| "No Unix FDs returned from OpenPipeWireRemote".to_string())?;
        let handle: i32 = reply
            .child_value(0)
            .get::<i32>()
            .or_else(|| reply.child_value(0).get::<u32>().map(|v| v as i32))
            .unwrap_or(0);

        let raw_fd = out_fd_list
            .get(handle)
            .or_else(|_| out_fd_list.get(0))
            .map_err(|e| format!("Failed to extract FD from UnixFDList at index {}: {}", handle, e))?;

        // Duplicate the FD so it remains valid after out_fd_list is dropped and freed
        // and keep it from the programs this worker starts: whoever holds it holds the screen capture.
        let owned_fd = nix::fcntl::fcntl(raw_fd, nix::fcntl::FcntlArg::F_DUPFD_CLOEXEC(3))
            .map_err(|e| format!("Failed to dup pipewire FD {}: {}", raw_fd, e))?;

        info!(
            pipewireFd = owned_fd,
            borrowedFd = raw_fd,
            handle = handle,
            replyType = %reply.type_().as_str(),
            "OpenPipeWireRemote extracted and duplicated owned FD"
        );

        Ok(owned_fd)
    }

    /// Closes a portal session cleanly.
    pub fn close_session(session_handle: &str) -> Result<(), String> {
        if session_handle.is_empty() {
            return Ok(());
        }
        let conn = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE)
            .map_err(|e| format!("Failed to get D-Bus connection: {}", e))?;

        debug!("Closing portal session: {}", session_handle);
        let (bus, interface) = if session_handle.starts_with(DIRECT_SESSION) {
            (capture_portal::WLR_BUS, "org.freedesktop.impl.portal.Session")
        } else {
            (PORTAL_BUS, SESSION_IFACE)
        };
        let _ = conn.call_sync(
            Some(bus),
            session_handle,
            interface,
            "Close",
            None,
            None,
            gio::DBusCallFlags::NONE,
            5000,
            gio::Cancellable::NONE,
        );

        Ok(())
    }

    fn dbus_request(
        conn: &gio::DBusConnection,
        method: &str,
        parameters: &glib::Variant,
    ) -> Result<HashMap<String, glib::Variant>, String> {
        let context = glib::MainContext::new();
        context
            .with_thread_default(|| {
                let loop_ = glib::MainLoop::new(Some(&context), false);
                let request_path_slot = Arc::new(Mutex::new(None::<String>));
                let result_slot = Arc::new(Mutex::new(None::<Result<HashMap<String, glib::Variant>, String>>));

                let timeout_fired = Arc::new(AtomicBool::new(false));
                let tf = timeout_fired.clone();
                let l_timer = loop_.clone();
                let res_timer = result_slot.clone();
                let timeout_source = glib::timeout_source_new_seconds(
                    10,
                    Some("portal-dbus-timeout"),
                    glib::Priority::DEFAULT,
                    move || {
                        tf.store(true, Ordering::SeqCst);
                        let mut res_guard = res_timer.lock().unwrap();
                        if res_guard.is_none() {
                            *res_guard = Some(Err("Portal request timed out waiting for Response signal".to_string()));
                        }
                        l_timer.quit();
                        ControlFlow::Break
                    },
                );
                timeout_source.attach(Some(&context));

                let l_sig = loop_.clone();
                let req_sig = request_path_slot.clone();
                let res_sig = result_slot.clone();

                let sub_id = conn.signal_subscribe(
                    None, // Must match any sender because portal daemon emits signals with unique bus name (:1.xxx)
                    Some(REQUEST_IFACE),
                    Some("Response"),
                    None, // match any request path, filter inside callback
                    None,
                    gio::DBusSignalFlags::NONE,
                    move |_conn, _sender, path, _iface, _signal, params| {
                        let expected_opt = req_sig.lock().unwrap().clone();
                        if let Some(expected_path) = expected_opt {
                            if path != expected_path {
                                return;
                            }
                        }

                        // Unpack Response(u, a{sv})
                        let response_code = params.child_value(0).get::<u32>().unwrap_or(1);
                        if response_code != 0 {
                            *res_sig.lock().unwrap() = Some(Err(format!("Portal request rejected with response code {}", response_code)));
                        } else {
                            let mut dict = HashMap::new();
                            let dict_variant = params.child_value(1);
                            for item in dict_variant.iter() {
                                let key = item.child_value(0).str().unwrap_or_default().to_string();
                                let val = item.child_value(1).child_value(0); // unwrap Variant value
                                dict.insert(key, val);
                            }
                            *res_sig.lock().unwrap() = Some(Ok(dict));
                        }

                        l_sig.quit();
                    },
                );

                // Execute the synchronous method call which returns (o) request_path
                let call_res = conn.call_sync(
                    Some(PORTAL_BUS),
                    PORTAL_PATH,
                    SCREENCAST_IFACE,
                    method,
                    Some(parameters),
                    None,
                    gio::DBusCallFlags::NONE,
                    10000,
                    gio::Cancellable::NONE,
                );

                let reply = match call_res {
                    Ok(r) => r,
                    Err(e) => {
                        conn.signal_unsubscribe(sub_id);
                        timeout_source.destroy();
                        return Err(format!("D-Bus method call {} failed: {}", method, e));
                    }
                };

                // Extract request object path from call reply
                let returned_path = reply
                    .child_value(0)
                    .get::<ObjectPath>()
                    .map(|p| p.to_string())
                    .or_else(|| reply.child_value(0).str().map(|s| s.to_string()))
                    .ok_or_else(|| format!("D-Bus method call {} did not return a valid request object path", method));

                match returned_path {
                    Ok(path) => {
                        *request_path_slot.lock().unwrap() = Some(path);
                        if result_slot.lock().unwrap().is_none() {
                            loop_.run();
                        }
                    }
                    Err(e) => {
                        conn.signal_unsubscribe(sub_id);
                        timeout_source.destroy();
                        return Err(e);
                    }
                }

                conn.signal_unsubscribe(sub_id);
                timeout_source.destroy();

                let final_result = result_slot
                    .lock()
                    .unwrap()
                    .take()
                    .unwrap_or_else(|| Err("Portal request failed without a response".to_string()));

                final_result
            })
            .unwrap_or_else(|_| Err("Failed to execute within thread default context".to_string()))
    }

    fn parse_streams(streams_variant: &glib::Variant) -> Result<(u32, Option<u32>), String> {
        for stream_item in streams_variant.iter() {
            let node_id = stream_item.child_value(0).get::<u32>().unwrap_or(0);
            let mut serial_opt = None;

            if stream_item.n_children() > 1 {
                let props_variant = stream_item.child_value(1);
                for prop_item in props_variant.iter() {
                    let key_val = prop_item.child_value(0);
                    let prop_key = key_val.str().unwrap_or_default();
                    if prop_key == "pipewire-serial" {
                        let val_wrapper = prop_item.child_value(1);
                        let val_variant = val_wrapper.child_value(0);
                        if let Some(s) = val_variant.get::<u32>() {
                            serial_opt = Some(s);
                        } else if let Some(s) = val_variant.get::<u64>() {
                            serial_opt = Some(s as u32);
                        }
                    }
                }
            }

            if node_id > 0 || serial_opt.is_some() {
                return Ok((node_id, serial_opt));
            }
        }

        Err("No valid stream found in portal streams response".to_string())
    }
}
