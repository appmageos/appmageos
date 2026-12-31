use base64::Engine;
use nix::libc;
use nix::sys::signal::{killpg, Signal};
use nix::unistd::{getsid, setgid, setuid, Gid, Pid, Uid};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use serde_json::json;
use std::env;
use std::io::{self, BufRead, Read, Seek, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// How long a close waits for the spawned shell (and only that child) to exit after hangup, unless `--close-wait-ms` says
/// otherwise. Bounded on purpose: a shell that ignores hangup is reported, never escalated to TERM/KILL.
const DEFAULT_CLOSE_WAIT_MS: u64 = 1500;

#[derive(Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Request {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Kill,
}

fn argument(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|arg| arg == name).and_then(|index| args.get(index + 1)).cloned()
}

fn send<W: Write + Send + 'static>(output: &Arc<Mutex<W>>, value: serde_json::Value) {
    if let Ok(mut output) = output.lock() {
        let _ = writeln!(output, "{value}");
        let _ = output.flush();
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let reader = io::BufReader::new(stdin);
    if let Err(error) = run(&args, reader, stdout, |code| std::process::exit(code), wait_for_shell) {
        eprintln!("AppMageOS PTY helper failed: {error}");
        std::process::exit(1);
    }
}

/// Shell state as OBSERVED by the helper's own wait thread. Nothing here is ever inferred.
const SHELL_RUNNING: u8 = 0;
const SHELL_EXITED: u8 = 1;
const SHELL_WAIT_FAILED: u8 = 2;

/// An owned kernel handle to the spawned shell. Signals go through it, never through a bare numeric PID, so a pid that the
/// wait thread already reaped (and the kernel may have reused) can never be signalled.
fn pidfd_open(pid: u32) -> Option<OwnedFd> {
    // SAFETY: pidfd_open takes a pid and flags and returns a new descriptor or -1; the descriptor is wrapped exactly once.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint) };
    if fd < 0 { None } else { Some(unsafe { OwnedFd::from_raw_fd(fd as i32) }) }
}

fn pidfd_signal(handle: &OwnedFd, signal: Option<Signal>) -> bool {
    let number = signal.map(|signal| signal as libc::c_int).unwrap_or(0);
    // SAFETY: the descriptor is owned and open for the call; a null siginfo asks for the default.
    unsafe { libc::syscall(libc::SYS_pidfd_send_signal, handle.as_raw_fd(), number, std::ptr::null::<libc::siginfo_t>(), 0 as libc::c_uint) == 0 }
}

/// Liveness of the OWNED shell from its pidfd: the descriptor becomes readable when the process terminates. `Some(true)`
/// means the kernel handle shows it has not terminated, `Some(false)` that it has, `None` that this could not be observed.
fn pidfd_alive(handle: &OwnedFd) -> Option<bool> {
    let mut fds = [libc::pollfd { fd: handle.as_raw_fd(), events: libc::POLLIN, revents: 0 }];
    // SAFETY: one valid pollfd for the duration of the call, zero timeout.
    let ready = unsafe { libc::poll(fds.as_mut_ptr(), 1, 0) };
    if ready < 0 { None } else { Some(ready == 0) }
}

/// The memory events file of the control group this process is in (cgroup v2).
fn memory_events_file(own_groups: &str) -> Option<PathBuf> {
    let group = own_groups.lines().find_map(|line| line.strip_prefix("0::"))?;
    Some(Path::new("/sys/fs/cgroup").join(group.trim_start_matches('/')).join("memory.events"))
}

/// How many processes of the group the kernel has ended for lack of memory, whichever limit was reached.
fn memory_kills(events: &str) -> Option<u64> {
    events.lines().find_map(|line| line.strip_prefix("oom_kill ")).and_then(|count| count.trim().parse().ok())
}

/// Tells the server when a program of this tab was ended for lack of memory. Only for a tab with a group of its own
/// (`--own-area`): in a shared group the count would be about somebody else's programs.
struct MemoryWatch<W: Write + Send + 'static> {
    file: PathBuf,
    told: Mutex<u64>,
    output: Arc<Mutex<W>>,
}

impl<W: Write + Send + 'static> MemoryWatch<W> {
    fn new(file: PathBuf, output: Arc<Mutex<W>>) -> Option<Self> {
        let told = memory_kills(&std::fs::read_to_string(&file).ok()?)?;
        Some(Self { file, told: Mutex::new(told), output })
    }

    fn check(&self) {
        let Some(kills) = std::fs::read_to_string(&self.file).ok().as_deref().and_then(memory_kills) else { return };
        let Ok(mut told) = self.told.lock() else { return };
        if kills > *told {
            send(&self.output, json!({ "type": "out-of-memory", "ended": kills - *told }));
            *told = kills;
        }
    }

    /// Sleeps until the kernel says that the file changed (kernfs reports it as POLLPRI on a descriptor that was read).
    fn follow(&self) {
        let Ok(mut events) = std::fs::File::open(&self.file) else { return };
        let mut text = String::new();
        loop {
            text.clear();
            if events.rewind().is_err() || events.read_to_string(&mut text).is_err() { return; }
            self.check();
            let mut fds = [libc::pollfd { fd: events.as_raw_fd(), events: libc::POLLPRI, revents: 0 }];
            // SAFETY: one valid pollfd for the duration of the call, no timeout.
            if unsafe { libc::poll(fds.as_mut_ptr(), 1, -1) } < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted { return; }
            // a program at its limit changes the file all the time
            thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Deliver what the kernel delivers when a terminal hangs up: SIGHUP then SIGCONT to the foreground process group of THIS
/// PTY and to the shell through its pidfd. Programs that ignore SIGHUP (nohup, trap, setsid, disown) are left alone.
/// Returns false, having sent nothing, when ownership of the shell cannot be established (no pidfd, or it is already gone).
fn hangup(master: &Arc<Mutex<Box<dyn MasterPty + Send>>>, shell: Option<&OwnedFd>, shell_pid: Option<u32>) -> bool {
    let Some(handle) = shell else { return false };
    let Some(pid) = shell_pid else { return false };
    // signal 0 through the pidfd: the owned shell process must still exist, or nothing is signalled at all
    if !pidfd_signal(handle, None) {
        return false;
    }
    // the group must belong to the session the shell leads: this PTY's foreground group, nothing else
    let foreground = master.lock().ok().and_then(|master| master.process_group_leader()).filter(|group| {
        *group > 1 && getsid(Some(Pid::from_raw(*group))).map(|sid| sid.as_raw() == pid as libc::pid_t).unwrap_or(false)
    });
    for signal in [Signal::SIGHUP, Signal::SIGCONT] {
        if let Some(group) = foreground {
            let _ = killpg(Pid::from_raw(group), signal);
        }
        let _ = pidfd_signal(handle, Some(signal));
    }
    true
}

/// The real shell wait. A seam so a wait failure can be driven in tests.
fn wait_for_shell(mut child: Box<dyn portable_pty::Child + Send + Sync>) -> io::Result<u32> {
    child.wait().map(|status| status.exit_code())
}

fn run<R, W, E, Wt>(args: &[String], input: R, output: W, exit_process: E, waiter: Wt) -> Result<(), Box<dyn std::error::Error>>
where
    R: BufRead + Send + 'static,
    W: Write + Send + 'static,
    E: Fn(i32) + Send + 'static,
    Wt: FnOnce(Box<dyn portable_pty::Child + Send + Sync>) -> io::Result<u32> + Send + 'static,
{
    let shell = argument(args, "--shell").unwrap_or_else(|| "/bin/sh".to_string());
    let cwd = argument(args, "--cwd").unwrap_or_else(|| "/".to_string());
    let uid = argument(args, "--uid").ok_or("missing uid")?.parse::<u32>()?;
    let gid = argument(args, "--gid").ok_or("missing gid")?.parse::<u32>()?;
    let cols = argument(args, "--cols").unwrap_or_else(|| "80".to_string()).parse::<u16>()?;
    let rows = argument(args, "--rows").unwrap_or_else(|| "24".to_string()).parse::<u16>()?;
    let close_wait_ms = argument(args, "--close-wait-ms").map(|value| value.parse::<u64>()).transpose()?.unwrap_or(DEFAULT_CLOSE_WAIT_MS).min(30_000);

    if Uid::effective().is_root() {
        setgid(Gid::from_raw(gid))?;
        setuid(Uid::from_raw(uid))?;
    }

    // The first frame says that this program runs: until then the server can't tell it from the launcher before it.
    let output_arc = Arc::new(Mutex::new(output));
    send(&output_arc, json!({ "type": "started" }));
    // Counted from before the first program of the tab.
    let memory = args.iter().any(|arg| arg == "--own-area").then(|| std::fs::read_to_string("/proc/self/cgroup").ok()).flatten()
        .as_deref().and_then(memory_events_file)
        .and_then(|file| MemoryWatch::new(file, output_arc.clone())).map(Arc::new);

    let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })?;
    let mut command = CommandBuilder::new(shell);
    if let Some(encoded) = argument(args, "--argv-json") {
        let argv: Vec<String> = serde_json::from_str(&encoded)?;
        if argv.is_empty() { return Err("empty program arguments".into()); }
        for arg in argv { command.arg(arg); }
    } else {
        command.arg("-l");
    }
    command.cwd(cwd);
    // The session server makes files for itself only (UMask=0077). A person's shell has the usual mask, like a login over SSH.
    command.umask(Some(0o022));
    let child = pair.slave.spawn_command(command)?;
    let shell_pid = child.process_id();
    // acquired BEFORE the wait thread exists: until wait() runs the shell cannot be reaped, so this handle is the shell
    let shell_handle = shell_pid.and_then(pidfd_open);
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let master: Arc<Mutex<Box<dyn MasterPty + Send>>> = Arc::new(Mutex::new(pair.master));
    if let Some(memory) = memory.clone() {
        thread::spawn(move || memory.follow());
    }
    let reader_output = output_arc.clone();

    thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => send(&reader_output, json!({
                    "type": "data",
                    "data": base64::engine::general_purpose::STANDARD.encode(&buffer[..count])
                })),
                Err(_) => break,
            }
        }
    });

    let wait_output = output_arc.clone();
    let shell_state = Arc::new(AtomicU8::new(SHELL_RUNNING));
    let wait_state = shell_state.clone();
    thread::spawn(move || match waiter(child) {
        Ok(code) => {
            // the shell itself may be what was ended: say so before its exit
            if let Some(memory) = memory { memory.check(); }
            wait_state.store(SHELL_EXITED, Ordering::SeqCst);
            send(&wait_output, json!({ "type": "exit", "exitCode": code }));
            exit_process(code as i32);
        }
        Err(error) => {
            // an observation failure is not an exit: nothing is invented, the helper keeps serving and says so
            wait_state.store(SHELL_WAIT_FAILED, Ordering::SeqCst);
            send(&wait_output, json!({ "type": "wait-failed", "error": error.kind().to_string() }));
        }
    });

    let mut closing = false;
    for line in input.lines() {
        let Ok(line) = line else { break; };
        let Ok(request) = serde_json::from_str::<Request>(&line) else { continue; };
        match request {
            Request::Input { data } => {
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) {
                    writer.write_all(&bytes)?;
                    writer.flush()?;
                }
            }
            Request::Resize { cols, rows } => {
                if let Ok(master) = master.lock() {
                    master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })?;
                }
            }
            Request::Kill => {
                closing = true;
                break;
            }
        }
    }
    if closing {
        // Hang up like a terminal does, then wait a bounded time for THIS shell child to exit. The wait thread reports the
        // real exit status and ends the process itself; every other outcome is reported here as an explicit state. No
        // TERM/KILL: surviving jobs are valid, and a hangup-ignoring shell is reported, not forced.
        let started = Instant::now();
        let report = |shell: &str, reason: &str| {
            send(&output_arc, json!({ "type": "closed", "shell": shell, "reason": reason, "waitedMs": started.elapsed().as_millis() as u64 }));
        };
        if !hangup(&master, shell_handle.as_ref(), shell_pid) {
            // no owned handle (or the shell is already gone): nothing was signalled; exiting still closes the PTY
            if shell_state.load(Ordering::SeqCst) == SHELL_EXITED {
                thread::sleep(Duration::from_millis(50));
                return Ok(());
            }
            report("unknown", "no-owned-shell-handle");
            return Ok(());
        }
        let bound = Duration::from_millis(close_wait_ms);
        while started.elapsed() < bound {
            match shell_state.load(Ordering::SeqCst) {
                SHELL_EXITED => {
                    // let the wait thread finish delivering the exit frame and ending the process
                    thread::sleep(Duration::from_millis(50));
                    return Ok(());
                }
                SHELL_WAIT_FAILED => {
                    report("unknown", "wait-failed");
                    return Ok(());
                }
                _ => thread::sleep(Duration::from_millis(10)),
            }
        }
        match shell_state.load(Ordering::SeqCst) {
            SHELL_EXITED => thread::sleep(Duration::from_millis(50)),
            SHELL_WAIT_FAILED => report("unknown", "wait-failed"),
            // "still-running" is claimed only from the owned kernel handle, never from the wait thread merely being pending
            _ => match shell_handle.as_ref().and_then(pidfd_alive) {
                Some(true) => report("still-running", "timeout"),
                Some(false) => report("unknown", "exit-not-yet-reported"),
                None => report("unknown", "liveness-unavailable"),
            },
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn test_argument_parser() {
        let args = vec![
            "appmage-pty-helper".to_string(),
            "--shell".to_string(),
            "/bin/bash".to_string(),
            "--uid".to_string(),
            "1000".to_string(),
        ];
        assert_eq!(argument(&args, "--shell"), Some("/bin/bash".to_string()));
        assert_eq!(argument(&args, "--uid"), Some("1000".to_string()));
        assert_eq!(argument(&args, "--gid"), None);
    }

    #[test]
    fn test_request_deserialization() {
        let input_json = r#"{"type":"input","data":"aGVsbG8="}"#;
        let req: Request = serde_json::from_str(input_json).unwrap();
        assert_eq!(req, Request::Input { data: "aGVsbG8=".to_string() });

        let resize_json = r#"{"type":"resize","cols":120,"rows":40}"#;
        let req: Request = serde_json::from_str(resize_json).unwrap();
        assert_eq!(req, Request::Resize { cols: 120, rows: 40 });

        let kill_json = r#"{"type":"kill"}"#;
        let req: Request = serde_json::from_str(kill_json).unwrap();
        assert_eq!(req, Request::Kill);
    }

    #[test]
    fn test_send_helper() {
        let buffer = Vec::new();
        let output = Arc::new(Mutex::new(buffer));
        send(&output, json!({"test": "value"}));
        
        let locked = output.lock().unwrap();
        let result_str = String::from_utf8(locked.clone()).unwrap();
        assert_eq!(result_str, "{\"test\":\"value\"}\n");
    }

    #[test]
    fn the_first_frame_says_that_the_helper_runs() {
        let s = session(1500);
        assert!(until(3000, || !frames(&s).is_empty()));
        assert!(frames(&s).starts_with("{\"type\":\"started\"}\n"), "{}", frames(&s));
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        let _ = s.done.join();
    }

    #[test]
    fn a_program_ended_for_lack_of_memory_is_told_once() {
        let own = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.appmage.Terminal-ab.scope\n";
        assert_eq!(memory_events_file(own).unwrap(), Path::new("/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.appmage.Terminal-ab.scope/memory.events"));
        assert_eq!(memory_events_file("3:cpu:/x\n"), None);
        let file = env::temp_dir().join(format!("appmage-memory-events-{}", std::process::id()));
        let count = |kills: u64| std::fs::write(&file, format!("low 0\nhigh 0\nmax 7\noom 9\noom_kill {kills}\noom_group_kill 0\n")).unwrap();
        count(3);
        let output = Arc::new(Mutex::new(Vec::new()));
        let watch = MemoryWatch::new(file.clone(), output.clone()).unwrap();
        let told = || String::from_utf8(output.lock().unwrap().clone()).unwrap();
        watch.check();
        assert_eq!(told(), "", "what was ended before the tab began is not its business");
        count(4);
        watch.check();
        watch.check();
        assert_eq!(told(), "{\"ended\":1,\"type\":\"out-of-memory\"}\n");
        std::fs::remove_file(&file).unwrap();
        assert!(MemoryWatch::new(file, output).is_none(), "without the file nothing is claimed");
    }

    #[test]
    fn test_run_invalid_args() {
        let args = vec!["appmage-pty-helper".to_string()];
        let input = Cursor::new(b"");
        let output = Vec::new();
        let res = run(&args, input, output, |_| {}, wait_for_shell);
        assert!(res.is_err());
        assert_eq!(res.err().unwrap().to_string(), "missing uid");
    }

    #[test]
    fn test_run_success() {
        // Run with valid args and /bin/echo to check basic exit flow
        let args = vec![
            "appmage-pty-helper".to_string(),
            "--shell".to_string(),
            "/bin/echo".to_string(),
            "--uid".to_string(),
            "1000".to_string(),
            "--gid".to_string(),
            "1000".to_string(),
        ];
        let input = Cursor::new(b"{\"type\":\"kill\"}\n");
        let output = Vec::new();
        let res = run(&args, input, output, |_| {}, wait_for_shell);
        assert!(res.is_ok());
    }

    // ---- close semantics: real shells, real signals, bounded waits ----

    struct Pipe(std::sync::mpsc::Receiver<Vec<u8>>, Vec<u8>, usize);
    impl Read for Pipe {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.2 >= self.1.len() {
                match self.0.recv() {
                    Ok(bytes) => { self.1 = bytes; self.2 = 0; }
                    Err(_) => return Ok(0),
                }
            }
            let count = (self.1.len() - self.2).min(buffer.len());
            buffer[..count].copy_from_slice(&self.1[self.2..self.2 + count]);
            self.2 += count;
            Ok(count)
        }
    }

    #[derive(Clone)]
    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    struct Session {
        send: std::sync::mpsc::Sender<Vec<u8>>,
        captured: Capture,
        exited: Arc<Mutex<Option<i32>>>,
        done: thread::JoinHandle<()>,
    }

    fn session(close_wait_ms: u64) -> Session {
        session_with(close_wait_ms, wait_for_shell)
    }

    fn session_with<Wt>(close_wait_ms: u64, waiter: Wt) -> Session
    where
        Wt: FnOnce(Box<dyn portable_pty::Child + Send + Sync>) -> io::Result<u32> + Send + 'static,
    {
        let (send, receive) = std::sync::mpsc::channel::<Vec<u8>>();
        let captured = Capture(Arc::new(Mutex::new(Vec::new())));
        let exited = Arc::new(Mutex::new(None));
        let exited_writer = exited.clone();
        let args: Vec<String> = [
            "appmage-pty-helper", "--shell", "/bin/sh", "--cwd", "/tmp",
            "--uid", &Uid::current().as_raw().to_string(), "--gid", &Gid::current().as_raw().to_string(),
            "--close-wait-ms", &close_wait_ms.to_string(),
        ].iter().map(|value| value.to_string()).collect();
        let output = captured.clone();
        let done = thread::spawn(move || {
            let reader = io::BufReader::new(Pipe(receive, Vec::new(), 0));
            let _ = run(&args, reader, output, move |code| { *exited_writer.lock().unwrap() = Some(code); }, waiter);
        });
        Session { send, captured, exited, done }
    }

    fn input(session: &Session, text: &str) {
        let line = json!({ "type": "input", "data": base64::engine::general_purpose::STANDARD.encode(text) });
        session.send.send(format!("{line}\n").into_bytes()).unwrap();
    }

    fn frames(session: &Session) -> String {
        String::from_utf8_lossy(&session.captured.0.lock().unwrap()).to_string()
    }

    fn until<F: Fn() -> bool>(limit_ms: u64, check: F) -> bool {
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(limit_ms) {
            if check() { return true; }
            thread::sleep(Duration::from_millis(20));
        }
        check()
    }

    fn running(marker: &str) -> bool {
        std::process::Command::new("pgrep").args(["-f", &format!("^sleep {marker}$")]).output()
            .map(|out| !out.stdout.is_empty()).unwrap_or(false)
    }

    fn reap(marker: &str) {
        let _ = std::process::Command::new("pkill").args(["-KILL", "-f", &format!("^sleep {marker}$")]).status();
    }

    #[test]
    fn close_hangs_up_a_default_foreground_job_and_confirms_the_shell_exit() {
        let s = session(1500);
        input(&s, "sleep 5771\n");
        assert!(until(3000, || running("5771")), "the foreground job started");
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        assert!(until(4000, || s.exited.lock().unwrap().is_some()), "the shell exit was confirmed: {}", frames(&s));
        assert!(frames(&s).contains("\"type\":\"exit\""));
        assert!(!frames(&s).contains("\"type\":\"closed\""), "no timeout report when the shell exited");
        assert!(until(3000, || !running("5771")), "a job with default signal handling ended with the hangup");
        reap("5771");
        let _ = s.done.join();
    }

    #[test]
    fn a_shell_makes_files_others_can_read_whatever_the_server_does() {
        // SAFETY: umask only swaps a number of this process.
        let before = unsafe { libc::umask(0o077) };
        let s = session(1500);
        input(&s, "echo mask-$(umask)-\n");
        let text = || frames(&s).lines().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .filter_map(|frame| frame["data"].as_str().and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok()))
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string()).collect::<String>();
        let shown = until(3000, || text().contains("mask-0022-"));
        let seen = text();
        unsafe { libc::umask(before) };
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        let _ = s.done.join();
        assert!(shown, "{seen}");
    }

    #[test]
    fn close_leaves_a_hangup_ignoring_job_alone_while_the_shell_exit_is_confirmed() {
        let s = session(1500);
        input(&s, "(trap '' HUP; exec sleep 5772)\n");
        assert!(until(3000, || running("5772")));
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        assert!(until(4000, || s.exited.lock().unwrap().is_some()), "the shell itself exited: {}", frames(&s));
        thread::sleep(Duration::from_millis(500));
        assert!(running("5772"), "nohup-style survival is preserved, no TERM or KILL escalation");
        reap("5772");
        let _ = s.done.join();
    }

    #[test]
    fn a_shell_that_ignores_hangup_is_reported_not_forced_and_the_helper_still_ends() {
        let s = session(400);
        input(&s, "trap '' HUP; sleep 5773\n");
        assert!(until(3000, || running("5773")));
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        assert!(until(4000, || frames(&s).contains("\"type\":\"closed\"")), "the bounded wait reported: {}", frames(&s));
        assert!(frames(&s).contains("\"shell\":\"still-running\""), "{}", frames(&s));
        assert!(s.exited.lock().unwrap().is_none(), "the shell never exited, so no exit frame was invented");
        assert!(running("5773"), "the job is not killed");
        reap("5773");
        let _ = s.done.join();
    }

    #[test]
    fn a_failed_wait_is_reported_as_unknown_never_as_an_invented_exit() {
        // the seam fails the observation immediately while the real shell keeps running; the test ends it afterwards
        let holder: Arc<Mutex<Option<Box<dyn portable_pty::Child + Send + Sync>>>> = Arc::new(Mutex::new(None));
        let keep = holder.clone();
        let s = session_with(1500, move |child| {
            *keep.lock().unwrap() = Some(child);
            Err(io::Error::new(io::ErrorKind::Other, "wait failed"))
        });
        input(&s, "sleep 5774\n");
        assert!(until(3000, || running("5774")));
        assert!(until(2000, || frames(&s).contains("\"type\":\"wait-failed\"")), "the failure is reported: {}", frames(&s));
        assert!(!frames(&s).contains("\"type\":\"exit\""), "no exit frame is invented");
        assert!(s.exited.lock().unwrap().is_none(), "the process-ending callback was not called");
        s.send.send(b"{\"type\":\"kill\"}\n".to_vec()).unwrap();
        assert!(until(4000, || frames(&s).contains("\"type\":\"closed\"")), "{}", frames(&s));
        assert!(frames(&s).contains("\"shell\":\"unknown\"") && frames(&s).contains("wait-failed"));
        assert!(!frames(&s).contains("\"type\":\"exit\""));
        if let Some(mut child) = holder.lock().unwrap().take() { let _ = child.kill(); let _ = child.wait(); }
        reap("5774");
        let _ = s.done.join();
    }

    #[test]
    fn the_shell_handle_is_an_owned_pidfd_and_a_reaped_shell_is_never_signalled() {
        let mut child = std::process::Command::new("/bin/sh").args(["-c", "exit 0"]).spawn().unwrap();
        let pid = child.id();
        let handle = pidfd_open(pid).expect("pidfd_open works on this kernel");
        // while the zombie is unreaped the owned handle still addresses it
        assert!(until(2000, || pidfd_signal(&handle, None)));
        child.wait().unwrap();
        // after the reap the same numeric pid is gone for the handle: nothing can be delivered, whoever reuses the number
        assert!(!pidfd_signal(&handle, Some(Signal::SIGHUP)));
        assert!(!pidfd_signal(&handle, None));
        let master: Arc<Mutex<Box<dyn MasterPty + Send>>> = Arc::new(Mutex::new(
            native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap().master,
        ));
        assert!(!hangup(&master, Some(&handle), Some(pid)), "hangup refuses a shell whose handle is dead");
        assert!(!hangup(&master, None, Some(pid)), "no handle means nothing is signalled, never a bare kill");
    }

    #[test]
    fn liveness_comes_from_the_owned_handle_not_from_a_pending_wait() {
        let mut child = std::process::Command::new("/bin/sleep").arg("5775").spawn().unwrap();
        let handle = pidfd_open(child.id()).unwrap();
        assert_eq!(pidfd_alive(&handle), Some(true), "a running shell is alive by its handle");
        child.kill().unwrap();
        assert!(until(2000, || pidfd_alive(&handle) == Some(false)), "a terminated shell is readable on its handle even before it is reaped");
        child.wait().unwrap();
        assert_eq!(pidfd_alive(&handle), Some(false));
    }
}
