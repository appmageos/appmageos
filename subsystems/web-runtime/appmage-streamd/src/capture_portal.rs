//! The screen-share portal's question (`appmage-streamd --capture-portal`, D-Bus name `org.freedesktop.impl.portal.desktop.appmage`).
//!
//! xdg-desktop-portal sends every program's request for the screen here. AppMageOS's own captures pass straight on to
//! xdg-desktop-portal-wlr; for everything else the person at this computer is asked first, by the session server, and
//! gets to choose the monitor. No answer, no dialog, a locked screen, the login screen and every error are a no.
//!
//! Whose request it is: xdg-desktop-portal names the asking program's bus connection in the request's path. The bus
//! knows the process of that connection and the kernel its program file. Only a process that runs this very file, or
//! the installed one, is ours; a name, an environment variable or a copy that a person made counts for nothing.
//!
//! The question is asked here and not in the source chooser, because the wlr backend stands still while its chooser
//! runs, and every running capture with it. When this program doesn't run, our own captures go on without it
//! (`source/portal.rs`) and nobody else gets the screen.

use std::cell::RefCell;
use std::collections::HashMap;
use std::os::fd::{AsRawFd, BorrowedFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

use futures_util::future::{select, Either};
use gio::prelude::*;
use glib::variant::ObjectPath;
use glib::Variant;
use tokio::sync::oneshot;
use tracing::{info, warn};

pub const BUS: &str = "org.freedesktop.impl.portal.desktop.appmage";
pub const WLR_BUS: &str = "org.freedesktop.impl.portal.desktop.wlr";
pub const PATH: &str = "/org/freedesktop/portal/desktop";
pub const SCREENCAST: &str = "org.freedesktop.impl.portal.ScreenCast";
const SCREENSHOT: &str = "org.freedesktop.impl.portal.Screenshot";
const SESSION: &str = "org.freedesktop.impl.portal.Session";
const REQUEST: &str = "org.freedesktop.impl.portal.Request";
const FRONTEND: &str = "/usr/lib/xdg-desktop-portal";
const INSTALLED: &str = "/usr/bin/appmage-streamd";

/// Portal answers.
const DONE: u32 = 0;
const REFUSED: u32 = 1;
const FAILED: u32 = 2;
const MONITOR: u32 = 1;

/// The person has 60 s; the server answers a little later at the latest.
const ANSWER_LIMIT: Duration = Duration::from_secs(75);
/// Drawing a region or choosing a colour, and taking the picture.
const PICK_LIMIT: Duration = Duration::from_secs(60);
/// Any call to the wlr backend. It answers at once or not at all.
const CALL_MS: i32 = 10_000;

const XML: &str = r#"<node>
<interface name="org.freedesktop.impl.portal.ScreenCast">
 <method name="CreateSession"><arg type="o" direction="in"/><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="out"/><arg type="a{sv}" direction="out"/></method>
 <method name="SelectSources"><arg type="o" direction="in"/><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="out"/><arg type="a{sv}" direction="out"/></method>
 <method name="Start"><arg type="o" direction="in"/><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="out"/><arg type="a{sv}" direction="out"/></method>
 <property name="AvailableSourceTypes" type="u" access="read"/><property name="AvailableCursorModes" type="u" access="read"/><property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.impl.portal.Screenshot">
 <method name="Screenshot"><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="out"/><arg type="a{sv}" direction="out"/></method>
 <method name="PickColor"><arg type="o" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="a{sv}" direction="in"/><arg type="u" direction="out"/><arg type="a{sv}" direction="out"/></method>
 <property name="version" type="u" access="read"/>
</interface>
<interface name="org.freedesktop.impl.portal.Session"><method name="Close"/><signal name="Closed"/></interface>
<interface name="org.freedesktop.impl.portal.Request"><method name="Close"/></interface>
</node>"#;

type Options = HashMap<String, Variant>;
type Answer = (u32, Options);

struct Session {
    ours: bool,
    cursor_mode: u32,
    object: gio::RegistrationId,
    /// Takes the question back when the session ends while it is open.
    asking: Option<oneshot::Sender<()>>,
}

struct Portal {
    bus: gio::DBusConnection,
    interfaces: gio::DBusNodeInfo,
    sessions: RefCell<HashMap<String, Session>>,
}

/// Runs the backend until its name is taken away.
pub fn run() -> i32 {
    // What it writes, pictures of the screen above all, is the person's alone.
    unsafe { libc::umask(0o077) };
    // On a thread of its own, outside tokio: glib's loop never returns there, and tokio's channels want a pause after some
    // hundred polls of one task. Without it they wake themselves for ever and never deliver.
    match std::thread::spawn(serve).join().unwrap_or_else(|_| Err("it panicked".into())) {
        Ok(()) => 0,
        Err(error) => {
            tracing::error!(error = %error, "The screen-share question can't run");
            1
        }
    }
}

fn serve() -> Result<(), String> {
    let text = |error: glib::Error| error.to_string();
    let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).map_err(text)?;
    let interfaces = gio::DBusNodeInfo::for_xml(XML).map_err(text)?;
    let portal = Rc::new(Portal { bus: bus.clone(), interfaces, sessions: RefCell::default() });
    for name in [SCREENCAST, SCREENSHOT] {
        let here = portal.clone();
        bus.register_object(PATH, &portal.interface(name))
            .method_call(move |_, sender, _, _, method, parameters, invocation| {
                let (here, sender, method) = (here.clone(), sender.map(str::to_string), method.to_string());
                glib::spawn_future_local(async move {
                    let answer = here.answer(sender.as_deref(), &method, &parameters).await.unwrap_or_else(|error| {
                        warn!(method = %method, error = %error, "A request for the screen failed");
                        (FAILED, Options::new())
                    });
                    invocation.return_value(Some(&answer.to_variant()));
                });
            })
            // What xdg-desktop-portal-wlr 0.8 offers. Screenshot version 1: the question about a picture is ours, not
            // the frontend's, which would remember one yes for all programs.
            .property(|_, _, _, interface, property| match (interface, property) {
                (SCREENCAST, "version") => 4u32,
                (SCREENCAST, _) => 3u32,
                _ => 1u32,
            }.to_variant())
            .build()
            .map_err(text)?;
    }
    portal.take_up_old_sessions();
    let here = portal.clone();
    #[allow(deprecated)]
    let _closed = bus.signal_subscribe(Some(WLR_BUS), Some(SESSION), Some("Closed"), None, None, gio::DBusSignalFlags::NONE, move |_, _, path, _, _, _| {
        if here.forget(path) {
            let _ = here.bus.emit_signal(None, path, SESSION, "Closed", None);
        }
    });
    let main = glib::MainLoop::new(None, false);
    let (quit, lost) = (main.clone(), Rc::new(std::cell::Cell::new(false)));
    let gone = lost.clone();
    let _name = gio::bus_own_name_on_connection(&bus, BUS, gio::BusNameOwnerFlags::NONE, |_, _| info!("Ready"), move |_, _| {
        gone.set(true);
        quit.quit();
    });
    main.run();
    if lost.get() { Err("another program has the name".into()) } else { Ok(()) }
}

impl Portal {
    fn interface(&self, name: &str) -> gio::DBusInterfaceInfo {
        self.interfaces.lookup_interface(name).expect("in the text above")
    }

    async fn answer(self: &Rc<Self>, sender: Option<&str>, method: &str, parameters: &Variant) -> Result<Answer, String> {
        // Only the frontend may ask: it is the one that knows who wants the screen.
        let frontend = self.pid(sender.ok_or("no sender")?).await?;
        if !same_file(&program(frontend), Path::new(FRONTEND)) {
            return Err(format!("asked by {} and not by the portal", program_name(frontend)));
        }
        let handle = parameters.child_value(0).str().unwrap_or_default().to_string();
        if matches!(method, "Screenshot" | "PickColor") {
            return self.picture(method, &handle, parameters).await;
        }
        let session = parameters.child_value(1).str().unwrap_or_default().to_string();
        let ours = match self.sessions.borrow().get(&session) {
            Some(session) => Some(session.ours),
            None if method == "CreateSession" => None,
            None => return Err("no such session".into()),
        };
        let mut options = options(&parameters.child_value(parameters.n_children() - 1));
        // One yes is for one time: nothing chosen earlier comes back without a question.
        options.remove("restore_data");
        options.remove("persist_mode");
        let app = parameters.child_value(2);
        match (method, ours) {
            ("CreateSession", _) => {
                let ours = self.is_ours(&handle).await;
                let answer = self.wlr(method, &(path(&handle)?, path(&session)?, app.str().unwrap_or_default(), options).to_variant()).await?;
                if answer.0 == DONE {
                    let object = self.export_session(&session)?;
                    self.sessions.borrow_mut().insert(session, Session { ours, cursor_mode: 1, object, asking: None });
                    self.note_sessions();
                }
                Ok(answer)
            }
            ("SelectSources", Some(true)) => self.wlr(method, &(path(&handle)?, path(&session)?, "", options).to_variant()).await,
            ("SelectSources", _) => {
                // Single windows can't be chosen yet.
                if options.get("types").and_then(|v| v.get::<u32>()).is_some_and(|types| types & MONITOR == 0) {
                    return Err("only monitors can be shared".into());
                }
                if let Some(entry) = self.sessions.borrow_mut().get_mut(&session) {
                    entry.cursor_mode = options.get("cursor_mode").and_then(|v| v.get()).unwrap_or(1);
                }
                Ok((DONE, Options::new()))
            }
            (_, Some(true)) => self.start(&handle, &session).await,
            _ => {
                let Some((monitor, _)) = self.ask(&handle, Some(&session), "share", app.str().unwrap_or_default()).await? else {
                    return Ok((REFUSED, Options::new()));
                };
                let cursor_mode = self.sessions.borrow().get(&session).ok_or("the session ended")?.cursor_mode;
                // The chosen monitor by name, the way the wlr backend remembers one: its chooser isn't asked.
                let chosen: Options = [("output_name".to_string(), monitor.to_variant())].into();
                let select: Options = [
                    ("types".to_string(), MONITOR.to_variant()),
                    ("cursor_mode".to_string(), cursor_mode.to_variant()),
                    ("restore_data".to_string(), ("wlroots", 1u32, chosen.to_variant()).to_variant()),
                ].into();
                let (code, _) = self.wlr("SelectSources", &(path(&handle)?, path(&session)?, "", select).to_variant()).await?;
                if code != DONE {
                    return Err(format!("{monitor} can't be shared"));
                }
                self.start(&handle, &session).await
            }
        }
    }

    async fn start(&self, handle: &str, session: &str) -> Result<Answer, String> {
        let (code, mut results) = self.wlr("Start", &(path(handle)?, path(session)?, "", "", Options::new()).to_variant()).await?;
        results.remove("restore_data");
        results.remove("persist_mode");
        Ok((code, results))
    }

    /// One picture. The program's own dialog, where the person draws the region or picks the colour, is the question;
    /// without one, ours is.
    async fn picture(self: &Rc<Self>, method: &str, handle: &str, parameters: &Variant) -> Result<Answer, String> {
        let app = parameters.child_value(1).str().unwrap_or_default().to_string();
        let interactive = method == "PickColor" || options(&parameters.child_value(3)).get("interactive").and_then(|v| v.get()).unwrap_or(false);
        let Some((monitor, question)) = self.ask(handle, None, if interactive { "pick" } else { "picture" }, &app).await? else {
            return Ok((REFUSED, Options::new()));
        };
        // The server counts a pick as open until it hears that it is done, or the connection ends: then as a no.
        if method == "PickColor" {
            // Not by the wlr backend, which stands still, and every capture with it, while the person chooses.
            let Ok(point) = output(&["slurp", "-p"]).await else { return Ok((REFUSED, Options::new())) };
            let color = color(&output(&["grim", "-g", text(&point)?, "-t", "ppm", "-"]).await?).ok_or("no colour")?;
            done(&question).await;
            return Ok((DONE, [("color".to_string(), color.to_variant())].into()));
        }
        let folder = runtime_dir()?.join("appmage/portal-pictures");
        make_private(&folder)?;
        remove_old_pictures(&folder);
        let file = folder.join(format!("{}.png", glib::uuid_string_random()));
        let name = file.display().to_string();
        if interactive {
            let Ok(region) = output(&["slurp"]).await else { return Ok((REFUSED, Options::new())) };
            output(&["grim", "-g", text(&region)?, &name]).await?;
            done(&question).await;
        } else {
            output(&["grim", "-o", &monitor, &name]).await?;
        }
        let uri = gio::File::for_path(&file).uri();
        Ok((DONE, [("uri".to_string(), uri.as_str().to_variant())].into()))
    }

    /// The person's answer: the monitor to show and the question's connection, or None for no.
    async fn ask(self: &Rc<Self>, handle: &str, session: Option<&str>, what: &str, app: &str) -> Result<Option<(String, gio::SocketConnection)>, String> {
        let program = program_name(self.asker(handle).await?); // an error when the program is gone
        let (take_back, taken_back) = oneshot::channel::<()>();
        let take_back = Rc::new(RefCell::new(Some(take_back)));
        if let Some(session) = session {
            let (stop, stopped) = oneshot::channel::<()>();
            self.sessions.borrow_mut().get_mut(session).ok_or("the session ended")?.asking = Some(stop);
            let take_back = take_back.clone();
            glib::spawn_future_local(async move {
                let _ = stopped.await;
                if let Some(take_back) = take_back.borrow_mut().take() { let _ = take_back.send(()); }
            });
        }
        let request = self.bus.register_object(handle, &self.interface(REQUEST)).method_call(move |_, _, _, _, _, _, invocation| {
            if let Some(take_back) = take_back.borrow_mut().take() { let _ = take_back.send(()); }
            invocation.return_value(None);
        }).build().map_err(|e| e.to_string())?;
        let question = serde_json::json!({ "t": "screen-request", "what": what, "app": app, "program": program }).to_string();
        let limit = Box::pin(glib::timeout_future(ANSWER_LIMIT));
        let answer = match select(Box::pin(ask_server(question)), select(taken_back, limit)).await {
            Either::Left((answer, _)) => answer,
            Either::Right(_) => Err("taken back, or no answer in time".into()),
        };
        let _ = self.bus.unregister_object(request);
        let (answer, connection) = answer?;
        let allowed = answer["t"] == "allow";
        info!(what, app, program = %program, allowed, code = answer["code"].as_str().unwrap_or_default(), "A program asked for the screen");
        Ok(allowed.then(|| (answer["monitor"].as_str().unwrap_or_default().to_string(), connection)))
    }

    /// The process that asked the frontend: its bus connection is in the request's path (`…/request/1_42/token`).
    async fn asker(&self, handle: &str) -> Result<u32, String> {
        self.pid(&sender_of(handle).ok_or("no sender in the request")?).await
    }

    async fn is_ours(&self, handle: &str) -> bool {
        match self.asker(handle).await {
            // The installed file as well: it may have been replaced since this program started.
            Ok(pid) => ["/proc/self/exe", INSTALLED].iter().any(|ours| same_file(&program(pid), Path::new(ours))),
            Err(_) => false,
        }
    }

    async fn pid(&self, name: &str) -> Result<u32, String> {
        let reply = self.bus.call_future(Some("org.freedesktop.DBus"), "/org/freedesktop/DBus", "org.freedesktop.DBus",
            "GetConnectionUnixProcessID", Some(&(name,).to_variant()), None, gio::DBusCallFlags::NONE, CALL_MS).await.map_err(|e| e.to_string())?;
        reply.child_value(0).get().ok_or_else(|| "no process".to_string())
    }

    async fn wlr(&self, method: &str, parameters: &Variant) -> Result<Answer, String> {
        let reply = self.bus.call_future(Some(WLR_BUS), PATH, SCREENCAST, method, Some(parameters), None, gio::DBusCallFlags::NONE, CALL_MS)
            .await.map_err(|e| e.to_string())?;
        Ok((reply.child_value(0).get().unwrap_or(FAILED), options(&reply.child_value(1))))
    }

    fn export_session(self: &Rc<Self>, session: &str) -> Result<gio::RegistrationId, String> {
        let here = Rc::downgrade(self);
        self.bus.register_object(session, &self.interface(SESSION)).method_call(move |bus, _, path, _, _, _, invocation| {
            invocation.return_value(None);
            let (bus, path) = (bus.clone(), path.to_string());
            if let Some(here) = here.upgrade() { here.forget(&path); }
            glib::spawn_future_local(async move { close_capture(&bus, &path).await });
        }).build().map_err(|e| e.to_string())
    }

    fn forget(&self, session: &str) -> bool {
        let Some(gone) = self.sessions.borrow_mut().remove(session) else { return false };
        if let Some(asking) = gone.asking { let _ = asking.send(()); }
        // Not while the object itself is being called.
        let bus = self.bus.clone();
        glib::idle_add_local_once(move || { let _ = bus.unregister_object(gone.object); });
        self.note_sessions();
        true
    }

    /// The open sessions, so that after a crash the next run can still end the captures the frontend knows.
    fn note_sessions(&self) {
        let open: Vec<String> = self.sessions.borrow().keys().cloned().collect();
        let written = noted().and_then(|file| {
            make_private(file.parent().ok_or("no folder")?)?;
            std::fs::write(&file, serde_json::json!(open).to_string()).map_err(|e| e.to_string())
        });
        if let Err(error) = written { warn!(error = %error, "Could not note the open sessions"); }
    }

    fn take_up_old_sessions(self: &Rc<Self>) {
        let old: Vec<String> = noted().ok().and_then(|file| std::fs::read(file).ok()).and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        for session in old.into_iter().filter(|path| path.starts_with(&format!("{PATH}/session/")) && Variant::is_object_path(path)) {
            if let Ok(object) = self.export_session(&session) {
                self.sessions.borrow_mut().insert(session.clone(), Session { ours: false, cursor_mode: 1, object, asking: None });
                let here = self.clone();
                glib::spawn_future_local(async move {
                    if here.frontend_ended(&session).await {
                        here.forget(&session);
                        close_capture(&here.bus, &session).await;
                    }
                });
            }
        }
    }

    /// Whether the frontend closed this session while nobody listened here.
    async fn frontend_ended(&self, session: &str) -> bool {
        self.bus.call_future(Some("org.freedesktop.portal.Desktop"), session, "org.freedesktop.DBus.Properties", "Get",
            Some(&("org.freedesktop.portal.Session", "version").to_variant()), None, gio::DBusCallFlags::NONE, CALL_MS).await
            .is_err_and(|e| [gio::DBusError::UnknownObject, gio::DBusError::UnknownMethod, gio::DBusError::UnknownInterface].iter().any(|kind| e.matches(*kind)))
    }
}

async fn close_capture(bus: &gio::DBusConnection, session: &str) {
    let _ = bus.call_future(Some(WLR_BUS), session, SESSION, "Close", None, None, gio::DBusCallFlags::NONE, CALL_MS).await;
}

/// Asks the session server, over the same kind of user-only socket as the phone camera's question. The question goes
/// away when the connection ends.
async fn ask_server(question: String) -> Result<(serde_json::Value, gio::SocketConnection), String> {
    let text = |error: glib::Error| error.to_string();
    let socket = runtime_dir()?.join("appmage-screen-share/question.sock");
    let connection = gio::SocketClient::new().connect_future(&gio::UnixSocketAddress::new(&socket)).await.map_err(text)?;
    let fd = connection.socket().as_raw_fd();
    // Safety: the connection outlives this borrow.
    let peer = nix::sys::socket::getsockopt(&unsafe { BorrowedFd::borrow_raw(fd) }, nix::sys::socket::sockopt::PeerCredentials).map_err(|e| e.to_string())?;
    let group = std::fs::read_to_string(format!("/proc/{}/cgroup", peer.pid())).unwrap_or_default();
    if !cfg!(debug_assertions) && !is_session_server(&group, nix::unistd::getuid().as_raw()) {
        return Err("the socket is not the session server's".into());
    }
    connection.output_stream().write_all_future(format!("{question}\n"), glib::Priority::DEFAULT).await.map_err(|(_, e)| e.to_string())?;
    let line = gio::DataInputStream::new(&connection.input_stream()).read_line_utf8_future(glib::Priority::DEFAULT).await.map_err(text)?;
    let answer = serde_json::from_str(line.ok_or("no answer")?.as_str()).map_err(|e| e.to_string())?;
    Ok((answer, connection))
}

async fn done(question: &gio::SocketConnection) {
    let _ = question.output_stream().write_all_future("done\n", glib::Priority::DEFAULT).await;
}

/// Whether a process belongs to the account's session server. The system's service manager puts it into its group; a
/// program of the account can only make groups below its own `user@` one.
fn is_session_server(cgroup: &str, uid: u32) -> bool {
    cgroup.lines().any(|line| line.contains(&format!("/user-session-server@{uid}.service")) && !line.contains("/user@"))
}

/// `:1.42` from `/org/freedesktop/portal/desktop/request/1_42/token`.
fn sender_of(handle: &str) -> Option<String> {
    let sender = handle.strip_prefix(PATH)?.strip_prefix("/request/")?.split('/').next()?;
    Some(format!(":{}", sender.replace('_', "."))).filter(|name| name.len() > 1)
}

fn program(pid: u32) -> PathBuf {
    format!("/proc/{pid}/exe").into()
}

/// The program file's own name, for the question.
fn program_name(pid: u32) -> String {
    std::fs::read_link(program(pid)).ok().and_then(|path| Some(path.file_name()?.to_string_lossy().trim_end_matches(" (deleted)").to_string())).unwrap_or_default()
}

/// Whether `a`, a running program, is `b`: the same file on the disk, or the same bytes in a file of the system. After a
/// system extension changed, a running program's file is another one with the same content. A copy that a person or a
/// container made is not root's.
fn same_file(a: &Path, b: &Path) -> bool {
    let (Ok(x), Ok(y)) = (std::fs::metadata(a), std::fs::metadata(b)) else { return false };
    (x.dev(), x.ino()) == (y.dev(), y.ino())
        || x.uid() == 0 && x.len() == y.len() && matches!((std::fs::read(a), std::fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

fn path(text: &str) -> Result<ObjectPath, String> {
    ObjectPath::try_from(text).map_err(|e| e.to_string())
}

fn options(dict: &Variant) -> Options {
    dict.get().unwrap_or_default()
}

fn runtime_dir() -> Result<PathBuf, String> {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).ok_or_else(|| "XDG_RUNTIME_DIR is not set".into())
}

fn noted() -> Result<PathBuf, String> {
    Ok(runtime_dir()?.join("appmage/capture-portal-sessions.json"))
}

fn make_private(folder: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder).map_err(|e| format!("{}: {e}", folder.display()))
}

/// A program reads its picture right after the answer; nobody deletes it.
fn remove_old_pictures(folder: &Path) {
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let age = entry.metadata().and_then(|m| m.modified()).ok().and_then(|time| time.elapsed().ok());
        if age.is_some_and(|age| age > Duration::from_secs(600)) { let _ = std::fs::remove_file(entry.path()); }
    }
}

/// What a program prints; an error when it says no or takes too long.
async fn output(command: &[&str]) -> Result<Vec<u8>, String> {
    let arguments: Vec<&std::ffi::OsStr> = command.iter().map(|a| a.as_ref()).collect();
    let child = gio::Subprocess::newv(&arguments, gio::SubprocessFlags::STDOUT_PIPE).map_err(|e| e.to_string())?;
    match select(child.communicate_future(None), Box::pin(glib::timeout_future(PICK_LIMIT))).await {
        Either::Left((printed, _)) => {
            let (out, _) = printed.map_err(|e| e.to_string())?;
            if child.is_successful() { Ok(out.map(|bytes| bytes.to_vec()).unwrap_or_default()) } else { Err(format!("{} failed", command[0])) }
        }
        Either::Right(_) => {
            child.force_exit();
            Err(format!("{} took too long", command[0]))
        }
    }
}

fn text(printed: &[u8]) -> Result<&str, String> {
    std::str::from_utf8(printed).map(str::trim).map_err(|e| e.to_string())
}

/// The first pixel of a binary PPM with one byte a channel: `P6 <width> <height> 255 <bytes>`.
fn color(picture: &[u8]) -> Option<(f64, f64, f64)> {
    let head = picture.iter().enumerate().filter(|(_, byte)| byte.is_ascii_whitespace()).nth(3)?.0;
    let pixel = picture.starts_with(b"P6").then(|| picture.get(head + 1..head + 4)).flatten()?;
    let channel = |at: usize| f64::from(pixel[at]) / 255.0;
    Some((channel(0), channel(1), channel(2)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_asking_connection_is_read_from_the_request_path_only() {
        assert_eq!(sender_of("/org/freedesktop/portal/desktop/request/1_42/appmage_start").as_deref(), Some(":1.42"));
        for other in ["", "/org/freedesktop/portal/desktop/request/", "/org/freedesktop/portal/desktop/session/1_42/x", "/a/request/1_42/x"] {
            assert_eq!(sender_of(other), None, "{other}");
        }
    }

    #[test]
    fn a_copy_of_the_name_is_not_our_program() {
        let me = Path::new("/proc/self/exe");
        assert!(same_file(&program(std::process::id()), me));
        let folder = std::env::temp_dir().join(format!("same-file-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let named_alike = folder.join(std::env::current_exe().unwrap().file_name().unwrap());
        std::fs::write(&named_alike, "#!/bin/sh\n").unwrap();
        assert!(!same_file(&named_alike, me));
        std::fs::copy(me, &named_alike).unwrap();
        assert!(!same_file(&named_alike, me) || nix::unistd::getuid().is_root(), "a person's copy with the same bytes");
        assert!(!same_file(Path::new("/nonexistent"), me));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_picked_colour_is_the_first_pixel() {
        assert_eq!(color(b"P6\n1 1\n255\n\xff\x00\x33"), Some((1.0, 0.0, 0.2)));
        assert_eq!(color(b"P6\n2 1\n255\n\x00\x20\x0a\xff\xff\xff").map(|c| c.0), Some(0.0));
        for other in [&b""[..], b"P6\n1 1\n255\n\xff", b"P5\n1 1\n255\nabc", b"slurp"] { assert_eq!(color(other), None); }
    }

    #[test]
    fn only_the_systems_session_server_may_answer() {
        assert!(is_session_server("0::/system.slice/system-user\\x2dsession\\x2dserver.slice/user-session-server@1000.service\n", 1000));
        for other in [
            "", "0::/system.slice/user-session-server@1001.service",
            "0::/user.slice/user-1000.slice/user@1000.service/app.slice/user-session-server@1000.service",
        ] {
            assert!(!is_session_server(other, 1000), "{other}");
        }
    }
}
