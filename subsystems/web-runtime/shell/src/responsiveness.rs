//! "window not responding" for every WebView the shell creates.
//!
//! A page whose web process stops answering (a deadlock, a runaway script) used to stay on
//! screen forever: you could not click or type in it, and nothing told you why. Found live on
//! the default VM 2026-12-06: the Assistant's window, its WebKitWebProcess main thread parked in
//! FUTEX_WAIT with no timeout and zero CPU, every other web process idle in poll.
//!
//! Detection is event-driven, never polled:
//! - WebKit's own `is-web-process-responsive` (it times a reply to input and other messages);
//! - a one-off probe (`evaluate_javascript("0")`) when a window is activated, so a frozen window
//!   is noticed when someone turns to it even before they click.
//!
//! Then (pure state machine in `step`, tested below; Epiphany's ephy-web-view.c is the model):
//! 1. still unresponsive after the wait (setting, default 5 s): record a diagnostic (journal
//!    `appmage-window-hang`: app, window, the shell's web processes with per-thread state) and
//!    report it to the server;
//! 2. try the cheap release: hide and re-show just that WebView, which makes WebKit drop and
//!    recreate its buffers (what a lock/unlock sometimes did by accident);
//! 3. still stuck: app windows show "<App> isn't responding. Wait / Reload" over the page;
//!    shell surfaces (panel, overlays, desktop, lock, login) reload by themselves, rate-limited.
//! Reload ends the web process and loads the page again; with the developer setting
//! "crash report" on, it ends the process with SIGABRT instead so systemd-coredump keeps a
//! stack (only when exactly one web process looks stuck).

use gtk4::glib;
use gtk4::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};
use webkit6::prelude::*;
use webkit6::WebView;

/// Seconds the cheap release gets before we decide the page is really stuck.
const RELEASE_SECS: u32 = 3;
/// After "Wait", ask again this much later if it is still stuck.
const WAIT_AGAIN_SECS: u32 = 10;
/// A hidden window is re-checked this often instead of prompting nobody.
const HIDDEN_RECHECK_SECS: u32 = 5;
/// After a reload, check it came back.
const RELOAD_CHECK_SECS: u32 = 15;
/// A shell surface that cannot be reloaded (limit reached, or auto-reload off) is re-checked.
const SHELL_STUCK_RECHECK_SECS: u32 = 30;
/// A probe reply must come within this when re-checking a suspected page.
const CHECK_PROBE_MS: u64 = 2000;
/// Shell surfaces reload by themselves at most this often.
const AUTO_RELOAD_LIMIT: usize = 3;
const AUTO_RELOAD_WINDOW: Duration = Duration::from_secs(600);
/// Probes on activation no more often than this per window.
const PROBE_MIN_GAP: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A person's app window: ask before reloading.
    App,
    /// Panel, overlays, desktop, lock, login: recover without asking.
    Shell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    pub wait_secs: u32,
    pub auto_reload_shell: bool,
    pub crash_report: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Policy { wait_secs: 5, auto_reload_shell: true, crash_report: false }
    }
}

impl Policy {
    /// From the desktop's settings message (`desktop-behavior` group), clamped.
    pub fn from_json(data: &serde_json::Value) -> Policy {
        let d = Policy::default();
        Policy {
            wait_secs: data["waitSeconds"].as_u64().map(|v| v.clamp(2, 60) as u32).unwrap_or(d.wait_secs),
            auto_reload_shell: data["autoReloadShell"].as_bool().unwrap_or(d.auto_reload_shell),
            crash_report: data["crashReport"].as_bool().unwrap_or(d.crash_report),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Responsive,
    /// WebKit said unresponsive; waiting `wait_secs` before acting.
    Suspect,
    /// Cheap release done; waiting to see whether it helped.
    Releasing,
    /// "<App> isn't responding" is on screen.
    Prompted,
    /// The person chose Wait, the window is hidden, or a shell surface may not reload yet.
    Waiting,
    /// Reloaded; waiting to see it come back.
    Reloading,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ev {
    /// WebKit flipped `is-web-process-responsive` to false.
    Unresponsive,
    /// WebKit says responsive again, or a probe answered.
    Responsive,
    /// An activation probe got no answer within `wait_secs` (already waited: act now).
    ProbeTimeout,
    /// The armed timer fired and a re-check found it still stuck.
    Timer,
    /// The person (or the Assistant) chose Wait.
    Wait,
    /// The person (or the Assistant) chose Reload.
    Reload,
    /// The web process ended (crash, our own reload, close).
    Terminated,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Act {
    Arm(u32),
    Disarm,
    Diagnose,
    Release,
    ShowPrompt,
    HidePrompt,
    Reload,
    Report(&'static str),
}

/// What `step` needs to know about the window right now.
#[derive(Debug, Clone, Copy)]
pub struct Ctx {
    pub kind: Kind,
    pub policy: Policy,
    /// The auto-reload limit for shell surfaces is not reached.
    pub reload_allowed: bool,
    /// The window is on screen (a prompt would be seen).
    pub visible: bool,
}

fn decide_stuck(ctx: Ctx) -> (Phase, Vec<Act>) {
    match ctx.kind {
        Kind::Shell if ctx.policy.auto_reload_shell && ctx.reload_allowed => (
            Phase::Reloading,
            vec![Act::Reload, Act::Report("reloaded"), Act::Arm(RELOAD_CHECK_SECS)],
        ),
        Kind::Shell => (Phase::Waiting, vec![Act::Report("stuck"), Act::Arm(SHELL_STUCK_RECHECK_SECS)]),
        Kind::App if !ctx.visible => (Phase::Waiting, vec![Act::Arm(HIDDEN_RECHECK_SECS)]),
        Kind::App => (Phase::Prompted, vec![Act::ShowPrompt, Act::Report("prompted")]),
    }
}

fn act_now() -> Vec<Act> {
    vec![Act::Report("unresponsive"), Act::Diagnose, Act::Release, Act::Arm(RELEASE_SECS)]
}

fn reload() -> (Phase, Vec<Act>) {
    (Phase::Reloading, vec![Act::HidePrompt, Act::Reload, Act::Report("reloaded"), Act::Arm(RELOAD_CHECK_SECS)])
}

/// The whole decision logic, free of GTK so it can be tested.
pub fn step(phase: Phase, ev: Ev, ctx: Ctx) -> (Phase, Vec<Act>) {
    use Phase::*;
    match (phase, ev) {
        // Anything asked to reload (Assistant / RPC) does so, whatever the phase.
        (_, Ev::Reload) => reload(),
        (Reloading, Ev::Terminated) => (Reloading, vec![]),
        (_, Ev::Terminated) => (Responsive, vec![Act::Disarm, Act::HidePrompt]),

        (Responsive, Ev::Unresponsive) => (Suspect, vec![Act::Arm(ctx.policy.wait_secs)]),
        (Responsive, Ev::ProbeTimeout) => (Releasing, act_now()),
        (Responsive, _) => (Responsive, vec![]),

        (Suspect, Ev::Responsive) => (Responsive, vec![Act::Disarm]),
        (Suspect, Ev::Timer) | (Suspect, Ev::ProbeTimeout) => (Releasing, act_now()),
        (Suspect, _) => (Suspect, vec![]),

        (Prompted, Ev::Responsive) => (Responsive, vec![Act::Disarm, Act::HidePrompt, Act::Report("recovered")]),
        (Prompted, Ev::Wait) => (Waiting, vec![Act::HidePrompt, Act::Report("waiting"), Act::Arm(WAIT_AGAIN_SECS)]),
        (Prompted, _) => (Prompted, vec![]),

        (Releasing | Waiting | Reloading, Ev::Responsive) => {
            (Responsive, vec![Act::Disarm, Act::HidePrompt, Act::Report("recovered")])
        }
        (Releasing | Waiting | Reloading, Ev::Timer) => decide_stuck(ctx),
        (p, _) => (p, vec![]),
    }
}

/// Keeps reload times inside the rate-limit window and says whether one more is allowed.
pub fn reload_allowed(history: &mut Vec<Instant>, now: Instant) -> bool {
    history.retain(|t| now.duration_since(*t) < AUTO_RELOAD_WINDOW);
    history.len() < AUTO_RELOAD_LIMIT
}

// ---------------------------------------------------------------------------------------------
// Diagnostics: the shell's own web processes, per-thread state, read from /proc. Never signals.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadSample {
    pub tid: u32,
    pub name: String,
    pub state: char,
    pub wchan: String,
    pub ticks: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcSample {
    pub pid: u32,
    pub state: char,
    pub wchan: String,
    /// First field of /proc/<pid>/syscall (the call it is blocked in), -1 if unknown.
    pub syscall: i64,
    pub ticks: u64,
    pub rss_kb: u64,
    pub threads: Vec<ThreadSample>,
}

/// Parses `/proc/<pid>/stat`: (state, utime + stime, ppid). The comm field may contain spaces.
pub fn parse_stat(stat: &str) -> Option<(char, u64, u32)> {
    let rest = &stat[stat.rfind(')')? + 2..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    let state = f.first()?.chars().next()?;
    let ppid = f.get(1)?.parse().ok()?;
    let ticks = f.get(11)?.parse::<u64>().ok()? + f.get(12)?.parse::<u64>().ok()?;
    Some((state, ticks, ppid))
}

fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default().trim().to_string()
}

fn sample_pid(pid: u32) -> Option<ProcSample> {
    let (state, ticks, _) = parse_stat(&read(&format!("/proc/{pid}/stat")))?;
    let syscall = read(&format!("/proc/{pid}/syscall"))
        .split_whitespace()
        .next()
        .and_then(|s| s.parse().ok())
        .unwrap_or(-1);
    let rss_kb = read(&format!("/proc/{pid}/status"))
        .lines()
        .find(|l| l.starts_with("VmRSS:"))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut threads = Vec::new();
    if let Ok(dir) = std::fs::read_dir(format!("/proc/{pid}/task")) {
        for entry in dir.flatten() {
            let Ok(tid) = entry.file_name().to_string_lossy().parse::<u32>() else { continue };
            let Some((tstate, tticks, _)) = parse_stat(&read(&format!("/proc/{pid}/task/{tid}/stat"))) else { continue };
            threads.push(ThreadSample {
                tid,
                name: read(&format!("/proc/{pid}/task/{tid}/comm")),
                state: tstate,
                wchan: read(&format!("/proc/{pid}/task/{tid}/wchan")),
                ticks: tticks,
            });
        }
    }
    threads.sort_by_key(|t| t.tid);
    Some(ProcSample { pid, state, wchan: read(&format!("/proc/{pid}/wchan")), syscall, ticks, rss_kb, threads })
}

/// The web processes this shell started.
pub fn sample_web_processes() -> Vec<ProcSample> {
    let me = std::process::id();
    let mut out = Vec::new();
    if let Ok(dir) = std::fs::read_dir("/proc") {
        for entry in dir.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else { continue };
            if !read(&format!("/proc/{pid}/comm")).starts_with("WebKitWebProces") {
                continue;
            }
            let Some((_, _, ppid)) = parse_stat(&read(&format!("/proc/{pid}/stat"))) else { continue };
            if ppid != me {
                continue;
            }
            if let Some(s) = sample_pid(pid) {
                out.push(s);
            }
        }
    }
    out.sort_by_key(|s| s.pid);
    out
}

/// Why a web process looks stuck between two samples, or None. An idle WebKit main thread
/// waits in poll (GLib main loop); a stopped one is 'T'; a deadlocked one waits on a futex
/// and uses no CPU.
pub fn stuck_reason(before: &ProcSample, after: &ProcSample) -> Option<&'static str> {
    if after.state == 'T' || after.state == 't' {
        return Some("stopped");
    }
    let main_ticks = |s: &ProcSample| s.threads.iter().find(|t| t.tid == s.pid).map(|t| t.ticks).unwrap_or(s.ticks);
    let idle_main = main_ticks(after) == main_ticks(before);
    if idle_main && after.wchan.contains("futex") && before.wchan.contains("futex") {
        return Some("main thread waits on a lock (futex) and uses no CPU");
    }
    if after.state == 'D' && before.state == 'D' {
        return Some("main thread in uninterruptible wait");
    }
    if !idle_main && after.state == 'R' && before.state == 'R' && main_ticks(after) > main_ticks(before) + 80 {
        return Some("main thread busy (script or layout loop)");
    }
    None
}

pub fn diagnosis_json(id: &str, app_id: &str, before: &[ProcSample], after: &[ProcSample]) -> serde_json::Value {
    let procs: Vec<serde_json::Value> = after
        .iter()
        .map(|a| {
            let b = before.iter().find(|b| b.pid == a.pid);
            let reason = b.and_then(|b| stuck_reason(b, a));
            serde_json::json!({
                "pid": a.pid,
                "state": a.state.to_string(),
                "wchan": a.wchan,
                "syscall": a.syscall,
                "cpuTicks": b.map(|b| a.ticks.saturating_sub(b.ticks)),
                "rssKb": a.rss_kb,
                "stuck": reason.is_some(),
                "reason": reason,
                "threads": a.threads.iter().map(|t| serde_json::json!({
                    "tid": t.tid, "name": t.name, "state": t.state.to_string(), "wchan": t.wchan,
                    "cpuTicks": b.and_then(|b| b.threads.iter().find(|x| x.tid == t.tid)).map(|x| t.ticks.saturating_sub(x.ticks)),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    let stuck: Vec<u32> = after
        .iter()
        .filter(|a| before.iter().find(|b| b.pid == a.pid).and_then(|b| stuck_reason(b, a)).is_some())
        .map(|a| a.pid)
        .collect();
    serde_json::json!({ "window": id, "appId": app_id, "stuckPids": stuck, "webProcesses": procs })
}

fn journal(json: &str) {
    use std::io::Write;
    if let Ok(mut child) = std::process::Command::new("systemd-cat")
        .args(["-t", "appmage-window-hang", "-p", "warning"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = writeln!(stdin, "{json}");
        }
        let _ = child.wait();
    }
}

// ---------------------------------------------------------------------------------------------
// GTK glue.

struct State {
    phase: Phase,
    timer: Option<glib::SourceId>,
    probe_gen: u64,
    last_probe: Option<Instant>,
    prompt: Option<gtk4::Widget>,
    prompt_window: Option<gtk4::Window>,
    reloads: Vec<Instant>,
    stuck_pids: Vec<u32>,
}

struct Watch {
    id: String,
    app_id: String,
    kind: Kind,
    view: glib::WeakRef<WebView>,
    state: RefCell<State>,
}

thread_local! {
    static POLICY: RefCell<Policy> = RefCell::new(Policy::default());
    static WATCHES: RefCell<HashMap<String, Rc<Watch>>> = RefCell::new(HashMap::new());
    static REPORTER: RefCell<Option<glib::WeakRef<WebView>>> = RefCell::new(None);
    static STYLE: RefCell<Option<gtk4::CssProvider>> = RefCell::new(None);
}

pub fn set_policy(policy: Policy) {
    POLICY.with(|p| *p.borrow_mut() = policy);
    println!("[Gtk Shell] responsiveness policy: {:?}", policy);
}

fn policy() -> Policy {
    POLICY.with(|p| *p.borrow())
}

/// The desktop WebView forwards reports to the server (DesktopWindowRpc.reportWindowResponsiveness).
pub fn set_reporter(desktop: &WebView) {
    REPORTER.with(|r| *r.borrow_mut() = Some(desktop.downgrade()));
}

fn report(watch: &Watch, state: &str, extra: Option<serde_json::Value>) {
    let mut detail = serde_json::json!({ "window": watch.id, "appId": watch.app_id, "kind": format!("{:?}", watch.kind).to_lowercase(), "state": state });
    if let Some(extra) = extra {
        detail["diagnosis"] = extra;
    }
    let text = detail.to_string();
    println!("[Gtk Shell] responsiveness {text}");
    let text = crate::page_text::js(&detail);
    let script = format!(
        "window.dispatchEvent(new CustomEvent('appmage-window-responsiveness', {{ detail: {text} }}));"
    );
    let reporter = REPORTER.with(|r| r.borrow().as_ref().and_then(|w| w.upgrade()));
    if let Some(desktop) = reporter {
        // The desktop itself may be the frozen one; its report then waits for its reload.
        if watch.view.upgrade().as_ref() != Some(&desktop) {
            desktop.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
        }
    }
}

/// Watch one WebView. `id` is the shell's window id (window_map key), used by recover().
pub fn watch(view: &WebView, id: &str, app_id: &str, kind: Kind) {
    let watch = Rc::new(Watch {
        id: id.to_string(),
        app_id: app_id.to_string(),
        kind,
        view: view.downgrade(),
        state: RefCell::new(State {
            phase: Phase::Responsive,
            timer: None,
            probe_gen: 0,
            last_probe: None,
            prompt: None,
            prompt_window: None,
            reloads: Vec::new(),
            stuck_pids: Vec::new(),
        }),
    });
    WATCHES.with(|w| w.borrow_mut().insert(id.to_string(), watch.clone()));

    let w = Rc::downgrade(&watch);
    view.connect_is_web_process_responsive_notify(move |v| {
        if let Some(w) = w.upgrade() {
            feed(&w, if v.is_web_process_responsive() { Ev::Responsive } else { Ev::Unresponsive });
        }
    });
    let w = Rc::downgrade(&watch);
    view.connect_web_process_terminated(move |_, _| {
        if let Some(w) = w.upgrade() {
            feed(&w, Ev::Terminated);
        }
    });
    let id_owned = id.to_string();
    let w = Rc::downgrade(&watch);
    view.connect_destroy(move |_| {
        if let Some(w) = w.upgrade() {
            if let Some(t) = w.state.borrow_mut().timer.take() {
                t.remove();
            }
            hide_prompt(&w);
        }
        WATCHES.with(|m| {
            let mut m = m.borrow_mut();
            if m.get(&id_owned).map(|x| x.view.upgrade().is_none()).unwrap_or(false) {
                m.remove(&id_owned);
            }
        });
    });
    // A window someone turns to gets one probe, so a page frozen while nobody looked is
    // noticed before they give up clicking.
    let w = Rc::downgrade(&watch);
    view.connect_map(move |_| {
        if let Some(w) = w.upgrade() {
            probe_on_activation(&w);
        }
    });
}

/// Hook a window's activation to the probe (the view's map signal covers first show).
pub fn watch_window_activation(window: &impl IsA<gtk4::Window>, id: &str) {
    let id = id.to_string();
    window.as_ref().connect_is_active_notify(move |win| {
        if !win.is_active() {
            return;
        }
        if let Some(w) = WATCHES.with(|m| m.borrow().get(&id).cloned()) {
            probe_on_activation(&w);
        }
    });
}

fn probe_on_activation(w: &Rc<Watch>) {
    {
        let mut st = w.state.borrow_mut();
        if st.phase != Phase::Responsive {
            return;
        }
        if st.last_probe.map(|t| t.elapsed() < PROBE_MIN_GAP).unwrap_or(false) {
            return;
        }
        st.last_probe = Some(Instant::now());
    }
    let wait = Duration::from_secs(policy().wait_secs as u64);
    let weak = Rc::downgrade(w);
    probe(w, wait, move |alive| {
        if let Some(w) = weak.upgrade() {
            if !alive && w.state.borrow().phase == Phase::Responsive {
                feed(&w, Ev::ProbeTimeout);
            }
        }
    });
}

/// Asks the page for a trivial answer; `done(true)` when it answers within `within`.
fn probe(w: &Rc<Watch>, within: Duration, done: impl Fn(bool) + 'static) {
    let Some(view) = w.view.upgrade() else { return };
    let generation = {
        let mut st = w.state.borrow_mut();
        st.probe_gen += 1;
        st.probe_gen
    };
    let done = Rc::new(done);
    let settled = Rc::new(std::cell::Cell::new(false));
    let (d1, s1) = (done.clone(), settled.clone());
    let weak = Rc::downgrade(w);
    view.evaluate_javascript("0", None, None, None::<&gtk4::gio::Cancellable>, move |res| {
        let current = weak.upgrade().map(|w| w.state.borrow().probe_gen == generation).unwrap_or(false);
        if current && !s1.replace(true) {
            d1(res.is_ok());
        }
    });
    glib::timeout_add_local_once(within, move || {
        if !settled.replace(true) {
            done(false);
        }
    });
}

/// Re-check after a timer: WebKit's own flag first, then a short probe.
fn check_then_feed(w: &Rc<Watch>) {
    let Some(view) = w.view.upgrade() else { return };
    if !view.is_web_process_responsive() {
        feed(w, Ev::Timer);
        return;
    }
    let weak = Rc::downgrade(w);
    probe(w, Duration::from_millis(CHECK_PROBE_MS), move |alive| {
        if let Some(w) = weak.upgrade() {
            feed(&w, if alive { Ev::Responsive } else { Ev::Timer });
        }
    });
}

fn feed(w: &Rc<Watch>, ev: Ev) {
    let visible = w.view.upgrade().map(|v| v.is_mapped()).unwrap_or(false);
    let ctx = {
        let mut st = w.state.borrow_mut();
        Ctx { kind: w.kind, policy: policy(), reload_allowed: reload_allowed(&mut st.reloads, Instant::now()), visible }
    };
    let phase = w.state.borrow().phase;
    let (next, acts) = step(phase, ev, ctx);
    if next != phase {
        println!("[Gtk Shell] responsiveness '{}': {:?} --{:?}--> {:?}", w.id, phase, ev, next);
    }
    w.state.borrow_mut().phase = next;
    if next != phase {
        persist_snapshot(None);
    }
    for act in acts {
        apply(w, act);
    }
}

fn apply(w: &Rc<Watch>, act: Act) {
    match act {
        Act::Arm(secs) => {
            if let Some(t) = w.state.borrow_mut().timer.take() {
                t.remove();
            }
            let weak = Rc::downgrade(w);
            let id = glib::timeout_add_local_once(Duration::from_secs(secs as u64), move || {
                if let Some(w) = weak.upgrade() {
                    w.state.borrow_mut().timer = None;
                    check_then_feed(&w);
                }
            });
            w.state.borrow_mut().timer = Some(id);
        }
        Act::Disarm => {
            if let Some(t) = w.state.borrow_mut().timer.take() {
                t.remove();
            }
        }
        Act::Diagnose => diagnose(w),
        Act::Release => {
            if let Some(view) = w.view.upgrade() {
                remap(&view);
            }
        }
        Act::ShowPrompt => show_prompt(w),
        Act::HidePrompt => hide_prompt(w),
        Act::Reload => do_reload(w),
        Act::Report(state) => report(w, state, None),
    }
}

/// Takes the page off the screen for a moment and puts it back, with the keyboard.
/// GTK gives the focus of a widget that hides to another one, or to none, and never returns it.
/// The page would go on drawing its caret while no key reached it: a lock screen nobody could
/// unlock without a mouse. So nothing has the focus meanwhile (keys go nowhere, not to another
/// page of the window), and the page takes it back unless the person has moved it.
fn remap(view: &WebView) {
    let root = view.root();
    let had_keyboard = root
        .as_ref()
        .and_then(|root| root.focus())
        .is_some_and(|focus| &focus == view.upcast_ref::<gtk4::Widget>() || focus.is_ancestor(view));
    if let (true, Some(root)) = (had_keyboard, &root) {
        root.set_focus(None::<&gtk4::Widget>);
    }
    view.set_visible(false);
    let weak = view.downgrade();
    glib::timeout_add_local_once(Duration::from_millis(150), move || {
        let Some(view) = weak.upgrade() else { return };
        view.set_visible(true);
        if had_keyboard && view.root().is_some_and(|root| root.focus().is_none()) {
            view.grab_focus();
        }
        view.queue_draw();
    });
}

/// Two samples a second apart, off the main thread; logged, journaled and reported.
fn diagnose(w: &Rc<Watch>) {
    let (id, app_id) = (w.id.clone(), w.app_id.clone());
    std::thread::spawn(move || {
        let before = sample_web_processes();
        std::thread::sleep(Duration::from_secs(1));
        let after = sample_web_processes();
        let json = diagnosis_json(&id, &app_id, &before, &after);
        let text = json.to_string();
        println!("[Gtk Shell] window-hang {text}");
        journal(&text);
        glib::MainContext::default().invoke(move || {
            let stuck: Vec<u32> = json["stuckPids"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_u64().map(|p| p as u32)).collect())
                .unwrap_or_default();
            if let Some(w) = WATCHES.with(|m| m.borrow().get(&id).cloned()) {
                w.state.borrow_mut().stuck_pids = stuck;
                persist_snapshot(Some(&json));
                report(&w, "diagnosed", Some(json));
            }
        });
    });
}

fn do_reload(w: &Rc<Watch>) {
    let Some(view) = w.view.upgrade() else { return };
    w.state.borrow_mut().reloads.push(Instant::now());
    let uri = view.uri().map(|u| u.to_string()).filter(|u| !u.is_empty() && u != "about:blank");
    let stuck = w.state.borrow().stuck_pids.clone();
    let mut captured = false;
    if policy().crash_report && stuck.len() == 1 {
        // Developer setting: end it with SIGABRT so systemd-coredump keeps a stack.
        let pid = nix::unistd::Pid::from_raw(stuck[0] as i32);
        captured = nix::sys::signal::kill(pid, nix::sys::signal::Signal::SIGABRT).is_ok();
        println!("[Gtk Shell] responsiveness '{}': crash report requested for pid {} ({})", w.id, stuck[0], captured);
    }
    if !captured {
        view.terminate_web_process();
    }
    let weak = view.downgrade();
    glib::timeout_add_local_once(Duration::from_millis(if captured { 800 } else { 120 }), move || {
        if let Some(view) = weak.upgrade() {
            match &uri {
                Some(uri) => view.load_uri(uri),
                None => view.reload(),
            }
        }
    });
}

/// Probe one watched window, or all of them (`id` None): the Assistant asking "is anything
/// frozen?". A page that does not answer within the wait follows the normal path.
pub fn probe_windows(id: Option<&str>) -> usize {
    let targets: Vec<Rc<Watch>> = WATCHES.with(|m| {
        m.borrow()
            .values()
            .filter(|w| id.map(|i| w.id == i || w.id.starts_with(i) || w.app_id == i).unwrap_or(true))
            .cloned()
            .collect()
    });
    for w in &targets {
        probe_on_activation(w);
    }
    targets.len()
}

/// Ask the watched window `id` to wait or reload (the desktop's message; the Assistant's RPC).
pub fn recover(id: &str, how: &str) -> bool {
    let Some(w) = WATCHES.with(|m| m.borrow().get(id).cloned()) else { return false };
    feed(&w, if how == "wait" { Ev::Wait } else { Ev::Reload });
    true
}

// ---------------------------------------------------------------------------------------------
// The notice. Native GTK: the frozen page cannot draw anything itself.

struct Words {
    title: &'static str,
    body: &'static str,
    wait: &'static str,
    reload: &'static str,
}

fn words() -> Words {
    let lang = std::env::var("LANG").unwrap_or_default();
    match lang.split('.').next().unwrap_or("").split('_').next().unwrap_or("") {
        "es" => Words {
            title: "{app} no responde",
            body: "Puede que vuelva por sí sola. Recargar la reinicia; lo que no esté guardado en ella puede perderse.",
            wait: "Esperar",
            reload: "Recargar",
        },
        "ar" => Words {
            title: "{app} لا يستجيب",
            body: "قد يعود من تلقاء نفسه. إعادة التحميل تبدؤه من جديد؛ قد يضيع ما لم يُحفظ فيه.",
            wait: "انتظار",
            reload: "إعادة التحميل",
        },
        "hi" => Words {
            title: "{app} जवाब नहीं दे रहा है",
            body: "यह अपने आप ठीक हो सकता है। रीलोड करने से यह फिर से शुरू होगा; जो सहेजा नहीं गया है वह खो सकता है।",
            wait: "प्रतीक्षा करें",
            reload: "रीलोड करें",
        },
        "ta" => Words {
            title: "{app} பதிலளிக்கவில்லை",
            body: "இது தானாகவே சரியாகலாம். மீண்டும் ஏற்றினால் இது மறுபடி தொடங்கும்; சேமிக்காதவை இழக்கப்படலாம்.",
            wait: "காத்திரு",
            reload: "மீண்டும் ஏற்று",
        },
        _ => Words {
            title: "{app} isn't responding",
            body: "It may come back by itself. Reload starts it again; anything not saved in it may be lost.",
            wait: "Wait",
            reload: "Reload",
        },
    }
}

const NOTICE_CSS: &str = "
.appmage-unresponsive-scrim { background-color: rgba(0, 0, 0, 0.38); }
.appmage-unresponsive { background-color: rgba(28, 28, 36, 0.96); color: #f4f4f8; border-radius: 16px;
  padding: 20px 22px; box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45); border: 1px solid rgba(255, 255, 255, 0.10); }
.appmage-unresponsive .title { font-weight: 700; font-size: 1.15em; }
.appmage-unresponsive .body { opacity: 0.82; }
.appmage-unresponsive button { border-radius: 10px; padding: 6px 16px; min-height: 30px;
  transition: background-color 150ms ease, transform 120ms ease; }
.appmage-unresponsive button:hover { background-color: rgba(255, 255, 255, 0.16); }
.appmage-unresponsive button:active { transform: scale(0.97); }
.appmage-unresponsive button.suggested-action:hover { filter: brightness(1.1); }
";

fn ensure_style() {
    STYLE.with(|cell| {
        if cell.borrow().is_some() {
            return;
        }
        let provider = gtk4::CssProvider::new();
        provider.load_from_string(NOTICE_CSS);
        if let Some(display) = gtk4::gdk::Display::default() {
            gtk4::style_context_add_provider_for_display(&display, &provider, gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION);
        }
        *cell.borrow_mut() = Some(provider);
    });
}

fn app_label(w: &Watch, view: &WebView) -> String {
    let title = view
        .root()
        .and_then(|r| r.downcast::<gtk4::Window>().ok())
        .and_then(|win| win.title())
        .map(|t| crate::supervisor::display_title(&t))
        .filter(|t| !t.is_empty() && t != "AppMageOS");
    title.unwrap_or_else(|| w.app_id.rsplit('.').next().unwrap_or("This app").to_string())
}

fn notice_card(w: &Rc<Watch>, label: &str) -> gtk4::Box {
    let t = words();
    let card = gtk4::Box::new(gtk4::Orientation::Vertical, 10);
    card.add_css_class("appmage-unresponsive");
    card.set_halign(gtk4::Align::Center);
    card.set_valign(gtk4::Align::Center);
    card.set_width_request(320);
    let title = gtk4::Label::new(Some(&t.title.replace("{app}", label)));
    title.add_css_class("title");
    title.set_wrap(true);
    title.set_xalign(0.0);
    let body = gtk4::Label::new(Some(t.body));
    body.add_css_class("body");
    body.set_wrap(true);
    body.set_max_width_chars(46);
    body.set_xalign(0.0);
    let buttons = gtk4::Box::new(gtk4::Orientation::Horizontal, 8);
    buttons.set_halign(gtk4::Align::End);
    let wait = gtk4::Button::with_label(t.wait);
    let reload = gtk4::Button::with_label(t.reload);
    reload.add_css_class("suggested-action");
    let id = w.id.clone();
    wait.connect_clicked(move |_| {
        recover(&id, "wait");
    });
    let id = w.id.clone();
    reload.connect_clicked(move |_| {
        recover(&id, "reload");
    });
    buttons.append(&wait);
    buttons.append(&reload);
    card.append(&title);
    card.append(&body);
    card.append(&buttons);
    card.set_widget_name("appmage-unresponsive-notice");
    reload.grab_focus();
    card
}

fn nearest_overlay(view: &WebView) -> Option<gtk4::Overlay> {
    let mut node = view.parent();
    while let Some(widget) = node {
        if let Ok(overlay) = widget.clone().downcast::<gtk4::Overlay>() {
            return Some(overlay);
        }
        node = widget.parent();
    }
    None
}

fn show_prompt(w: &Rc<Watch>) {
    hide_prompt(w);
    let Some(view) = w.view.upgrade() else { return };
    ensure_style();
    let label = app_label(w, &view);
    let card = notice_card(w, &label);
    if let Some(overlay) = nearest_overlay(&view) {
        let scrim = gtk4::Box::new(gtk4::Orientation::Vertical, 0);
        scrim.add_css_class("appmage-unresponsive-scrim");
        scrim.set_halign(gtk4::Align::Fill);
        scrim.set_valign(gtk4::Align::Fill);
        scrim.append(&card);
        card.set_vexpand(true);
        overlay.add_overlay(&scrim);
        w.state.borrow_mut().prompt = Some(scrim.upcast());
    } else {
        // No overlay to draw over (bare WebView windows): a small window of its own.
        let win = gtk4::Window::builder().title(t_title(&label)).resizable(false).build();
        if let Some(parent) = view.root().and_then(|r| r.downcast::<gtk4::Window>().ok()) {
            win.set_transient_for(Some(&parent));
        }
        win.set_child(Some(&card));
        win.present();
        w.state.borrow_mut().prompt_window = Some(win);
    }
}

fn t_title(label: &str) -> String {
    words().title.replace("{app}", label)
}

fn hide_prompt(w: &Watch) {
    let (prompt, window) = {
        let mut st = w.state.borrow_mut();
        (st.prompt.take(), st.prompt_window.take())
    };
    if let Some(prompt) = prompt {
        if let Some(overlay) = prompt.parent().and_then(|p| p.downcast::<gtk4::Overlay>().ok()) {
            overlay.remove_overlay(&prompt);
        }
    }
    if let Some(window) = window {
        window.destroy();
    }
}

/// `$XDG_RUNTIME_DIR/appmage/window-responsiveness-<shell pid>.json`: what is watched, each phase, and the
/// last diagnosis. Read by `just window-hang-report`; written only when something changes.
fn persist_snapshot(diagnosis: Option<&serde_json::Value>) {
    let dir = std::env::var("XDG_RUNTIME_DIR")
        .unwrap_or_else(|_| format!("/run/user/{}", nix::unistd::Uid::current().as_raw()));
    let path = format!("{dir}/appmage/window-responsiveness-{}.json", std::process::id());
    let mut doc = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    doc["shellPid"] = serde_json::json!(std::process::id());
    doc["windows"] = snapshot();
    if let Some(d) = diagnosis {
        doc["lastDiagnosis"] = d.clone();
    }
    let _ = std::fs::create_dir_all(format!("{dir}/appmage"));
    let tmp = format!("{path}.tmp");
    if std::fs::write(&tmp, doc.to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// What is being watched and its phase.
pub fn snapshot() -> serde_json::Value {
    WATCHES.with(|m| {
        let list: Vec<serde_json::Value> = m
            .borrow()
            .values()
            .map(|w| serde_json::json!({ "window": w.id, "appId": w.app_id, "kind": format!("{:?}", w.kind).to_lowercase(), "phase": format!("{:?}", w.state.borrow().phase) }))
            .collect();
        serde_json::json!(list)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(kind: Kind) -> Ctx {
        Ctx { kind, policy: Policy::default(), reload_allowed: true, visible: true }
    }

    #[test]
    fn app_window_full_path_wait_then_reload() {
        let c = ctx(Kind::App);
        let (p, a) = step(Phase::Responsive, Ev::Unresponsive, c);
        assert_eq!((p, a), (Phase::Suspect, vec![Act::Arm(5)]));
        let (p, a) = step(p, Ev::Timer, c);
        assert_eq!(p, Phase::Releasing);
        assert_eq!(a, vec![Act::Report("unresponsive"), Act::Diagnose, Act::Release, Act::Arm(RELEASE_SECS)]);
        let (p, a) = step(p, Ev::Timer, c);
        assert_eq!((p, a), (Phase::Prompted, vec![Act::ShowPrompt, Act::Report("prompted")]));
        let (p, a) = step(p, Ev::Wait, c);
        // The server hears it (it must not keep showing "prompted" while the person waits).
        assert_eq!((p, a), (Phase::Waiting, vec![Act::HidePrompt, Act::Report("waiting"), Act::Arm(WAIT_AGAIN_SECS)]));
        let (p, a) = step(p, Ev::Timer, c);
        assert_eq!((p, a), (Phase::Prompted, vec![Act::ShowPrompt, Act::Report("prompted")]));
        let (p, a) = step(p, Ev::Reload, c);
        assert_eq!(p, Phase::Reloading);
        assert_eq!(a, vec![Act::HidePrompt, Act::Reload, Act::Report("reloaded"), Act::Arm(RELOAD_CHECK_SECS)]);
        // Our own reload ends the old process: no reset, keep checking.
        let (p, a) = step(p, Ev::Terminated, c);
        assert_eq!((p, a), (Phase::Reloading, vec![]));
        let (p, a) = step(p, Ev::Responsive, c);
        assert_eq!((p, a), (Phase::Responsive, vec![Act::Disarm, Act::HidePrompt, Act::Report("recovered")]));
    }

    #[test]
    fn recovery_cancels_the_prompt_and_the_wait() {
        let c = ctx(Kind::App);
        assert_eq!(step(Phase::Suspect, Ev::Responsive, c), (Phase::Responsive, vec![Act::Disarm]));
        assert_eq!(
            step(Phase::Prompted, Ev::Responsive, c),
            (Phase::Responsive, vec![Act::Disarm, Act::HidePrompt, Act::Report("recovered")])
        );
        // The cheap release worked.
        assert_eq!(
            step(Phase::Releasing, Ev::Responsive, c),
            (Phase::Responsive, vec![Act::Disarm, Act::HidePrompt, Act::Report("recovered")])
        );
        // A crash or close mid-way resets and removes the notice.
        assert_eq!(step(Phase::Prompted, Ev::Terminated, c), (Phase::Responsive, vec![Act::Disarm, Act::HidePrompt]));
    }

    #[test]
    fn activation_probe_timeout_acts_at_once() {
        let (p, a) = step(Phase::Responsive, Ev::ProbeTimeout, ctx(Kind::App));
        assert_eq!(p, Phase::Releasing);
        assert!(a.contains(&Act::Diagnose) && a.contains(&Act::Release));
    }

    #[test]
    fn hidden_app_window_is_not_prompted() {
        let c = Ctx { visible: false, ..ctx(Kind::App) };
        assert_eq!(step(Phase::Releasing, Ev::Timer, c), (Phase::Waiting, vec![Act::Arm(HIDDEN_RECHECK_SECS)]));
    }

    #[test]
    fn shell_surfaces_reload_by_themselves_within_limits() {
        let c = ctx(Kind::Shell);
        let (p, a) = step(Phase::Releasing, Ev::Timer, c);
        assert_eq!(p, Phase::Reloading);
        assert_eq!(a, vec![Act::Reload, Act::Report("reloaded"), Act::Arm(RELOAD_CHECK_SECS)]);
        let limited = Ctx { reload_allowed: false, ..c };
        assert_eq!(
            step(Phase::Releasing, Ev::Timer, limited),
            (Phase::Waiting, vec![Act::Report("stuck"), Act::Arm(SHELL_STUCK_RECHECK_SECS)])
        );
        let off = Ctx { policy: Policy { auto_reload_shell: false, ..Policy::default() }, ..c };
        assert_eq!(step(Phase::Releasing, Ev::Timer, off).0, Phase::Waiting);
        assert!(!step(Phase::Releasing, Ev::Timer, ctx(Kind::Shell)).1.contains(&Act::ShowPrompt));
    }

    #[test]
    fn responsive_page_ignores_stray_events() {
        let c = ctx(Kind::App);
        for ev in [Ev::Responsive, Ev::Timer, Ev::Wait] {
            assert_eq!(step(Phase::Responsive, ev, c), (Phase::Responsive, vec![]));
        }
    }

    #[test]
    fn auto_reload_rate_limit() {
        let now = Instant::now();
        let mut h = vec![now, now, now];
        assert!(!reload_allowed(&mut h, now));
        let mut h = vec![now];
        assert!(reload_allowed(&mut h, now));
    }

    #[test]
    fn policy_from_settings_is_clamped() {
        let p = Policy::from_json(&serde_json::json!({ "waitSeconds": 999, "autoReloadShell": false, "crashReport": true }));
        assert_eq!(p, Policy { wait_secs: 60, auto_reload_shell: false, crash_report: true });
        assert_eq!(Policy::from_json(&serde_json::json!({})), Policy::default());
    }

    #[test]
    fn stat_parsing_handles_spaces_in_names() {
        let stat = "290755 (WebKitWebProces) S 290491 290491 266149 0 -1 4194560 1 0 0 0 9000 5187 0 0 20 0 25 0";
        assert_eq!(parse_stat(stat), Some(('S', 14187, 290491)));
        let stat = "291183 (Core: Scrolling) S 1 1 1 0 -1 0 0 0 0 0 50 7 0 0 20 0 1 0";
        assert_eq!(parse_stat(stat), Some(('S', 57, 1)));
    }

    fn proc(pid: u32, state: char, wchan: &str, ticks: u64) -> ProcSample {
        ProcSample {
            pid,
            state,
            wchan: wchan.into(),
            syscall: 202,
            ticks,
            rss_kb: 0,
            threads: vec![ThreadSample { tid: pid, name: "WebKitWebProces".into(), state, wchan: wchan.into(), ticks }],
        }
    }

    /// Every place the shell builds a long-lived WebView must watch it. Browser tabs
    /// and native dialogs are excluded on purpose (the browser has its own page handling; a
    /// dialog lives seconds).
    #[test]
    fn every_long_lived_webview_is_watched() {
        let sources = [
            ("desktop.rs", include_str!("desktop.rs"), 2),
            ("supervisor.rs", include_str!("supervisor.rs"), 1),
            ("overlay.rs", include_str!("overlay.rs"), 1),
            ("lock.rs", include_str!("lock.rs"), 1),
            ("login.rs", include_str!("login.rs"), 1),
        ];
        for (name, text, builders) in sources {
            assert_eq!(text.matches("WebView::builder()").count(), builders, "{name}: WebView sites changed; watch any new one");
            assert!(
                text.matches("responsiveness::watch(").count() >= builders
                    || text.matches("watch(&webview").count() >= builders,
                "{name}: a WebView is not watched for 'not responding'"
            );
        }
        let desktop = include_str!("desktop.rs");
        assert!(desktop.contains("\"set_responsiveness_policy\""), "the desktop can set the policy");
        assert!(desktop.contains("\"recover_window\""), "the Assistant can recover a window");
        assert!(desktop.contains("\"probe_window\""), "the Assistant can ask whether windows respond");
        assert!(desktop.contains("responsiveness::set_reporter"), "reports reach the server");
    }

    #[test]
    fn the_default_vm_freeze_is_classified_stuck() {
        // 2026-12-06: main thread FUTEX_WAIT, zero CPU across the samples.
        let b = proc(290755, 'S', "futex_do_wait", 14187);
        assert!(stuck_reason(&b, &b.clone()).is_some());
        // An idle page waits in poll.
        let idle = proc(290517, 'S', "poll_schedule_timeout.constprop.0", 900);
        assert_eq!(stuck_reason(&idle, &idle.clone()), None);
        // A SIGSTOPped one is stopped.
        let t = proc(1, 'T', "do_signal_stop", 5);
        assert_eq!(stuck_reason(&t, &t.clone()), Some("stopped"));
        // A futex wait that is making progress is not stuck.
        let moving = proc(2, 'S', "futex_do_wait", 120);
        assert_eq!(stuck_reason(&proc(2, 'S', "futex_do_wait", 100), &moving), None);
        let j = diagnosis_json("singleton-org.appmage.Agent", "org.appmage.Agent", &[b.clone(), idle.clone()], &[b, idle]);
        assert_eq!(j["stuckPids"], serde_json::json!([290755]));
    }
}
