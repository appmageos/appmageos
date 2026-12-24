pub mod glib_bridge;
pub use glib_bridge::GlibBridge;

/// True when this process runs one session for its own systemd unit (a per-session worker);
/// false in the shared daemon, which serves VM consoles and handed-off sessions. A fatal media
/// error may end the process only in the first case: in the daemon it ended every session.
pub static STANDALONE_SESSION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn standalone_session() -> bool {
    STANDALONE_SESSION.load(std::sync::atomic::Ordering::Relaxed)
}

/// What this worker's end tells systemd (session/viewer.rs SESSION_OVER), whoever ends it.
static EXIT_STATUS: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

pub fn exit_with(status: i32) {
    EXIT_STATUS.store(status, std::sync::atomic::Ordering::SeqCst);
}

pub fn exit_status() -> i32 {
    EXIT_STATUS.load(std::sync::atomic::Ordering::SeqCst)
}

/// How long a session's worker may take to close; it normally takes 0.2 s.
const CLOSE_DEADLINE: std::time::Duration = std::time::Duration::from_millis(800);

/// Call before a session closes, whoever ends it. GStreamer can block for ever while the pipeline
/// stops, and until this worker is gone the person can open no other session on this computer.
/// The shared daemon has other sessions to serve: nothing ends it.
pub fn closing(session_id: &str) -> Option<Deadline> {
    let late = session_id.to_string();
    standalone_session().then(|| Deadline::start(CLOSE_DEADLINE, move || {
        tracing::error!(sessionId = %late, "The media pipeline did not stop in time; ending the worker");
        // Not exit(): its handlers wait for the same threads. The kernel frees everything, and
        // the unit's ExecStopPost removes the microphone.
        unsafe { libc::_exit(exit_status()) }
    }))
}

/// Runs `late` on its own thread when `done` isn't called within the time given. It needs no
/// async worker and no GLib loop, so it works when those are what is stuck.
pub struct Deadline(std::sync::mpsc::Sender<()>);

impl Deadline {
    pub fn start(within: std::time::Duration, late: impl FnOnce() + Send + 'static) -> Self {
        let (done, wait) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if wait.recv_timeout(within) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) { late(); }
        });
        Self(done)
    }

    pub fn done(self) {
        let _ = self.0.send(());
    }
}

#[cfg(test)]
mod deadline_tests {
    use super::Deadline;
    use std::{sync::mpsc::channel, thread::sleep, time::Duration};

    /// The deadline ends the process, so this test runs itself again as one that hangs.
    #[test]
    fn a_session_that_is_over_says_so_also_when_its_close_hangs() {
        const HANG: &str = "APPMAGE_TEST_HANG_WHILE_CLOSING";
        if let Ok(status) = std::env::var(HANG) {
            super::STANDALONE_SESSION.store(true, std::sync::atomic::Ordering::Relaxed);
            super::exit_with(status.parse().unwrap());
            let _closing = super::closing("test");
            sleep(Duration::from_secs(20));
            return;
        }
        for status in [0, crate::session::viewer::SESSION_OVER] {
            let ended = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "runtime::deadline_tests::a_session_that_is_over_says_so_also_when_its_close_hangs"])
                .env(HANG, status.to_string()).output().unwrap();
            assert_eq!(ended.status.code(), Some(status));
            assert!(!String::from_utf8_lossy(&ended.stdout).contains("test result"), "the deadline ended it");
        }
    }

    #[test]
    fn a_close_that_hangs_is_ended_and_one_that_finishes_is_not() {
        let (tx, rx) = channel();
        let hung = Deadline::start(Duration::from_millis(50), { let tx = tx.clone(); move || tx.send("hung").unwrap() });
        sleep(Duration::from_millis(300));
        assert_eq!(rx.try_recv(), Ok("hung"));
        drop(hung);
        Deadline::start(Duration::from_millis(50), move || { let _ = tx.send("finished"); }).done();
        sleep(Duration::from_millis(300));
        assert!(rx.try_recv().is_err());
    }
}
