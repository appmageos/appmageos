//! Whether a viewer is connected to this worker, and when a session without one is over. The computer
//! ends it by itself, also when nobody can tell it to: a phone that is gone, no connection to the portal.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

/// How long a session of this kind waits for its viewer. The computer isn't told which phone asked for an
/// input-only session, so a phone that comes back gets a second one: the one it left ends soon. A private
/// desktop holds a person's open programs and never ends for this, also after they signed in to it.
pub fn abandoned_after(mode: Option<&str>) -> Option<Duration> {
    match mode {
        Some("input") => Some(Duration::from_secs(120)),
        Some("shadow") => Some(Duration::from_secs(600)), // appmage-remote-sessionctl has the same time
        _ => None,
    }
}
/// The exit status that ends a session for good: systemd doesn't start the worker again
/// (RestartPreventExitStatus), and the unit's ExecStopPost has the session closed.
pub const SESSION_OVER: i32 = 2;
const SEEN: &str = "viewer-seen";

/// The connected peer, by the address of its webrtcbin; 0 when there is none. A departed peer's
/// late events say nothing about the one that replaced it.
///
/// The relay's word that a viewer went is only a doubt: it knows the browser's line to the relay, while the
/// picture may take another way, and it doesn't say which browser it means. A doubted peer is there as long as
/// something comes from it: at least a heartbeat of its data channels, every 30 s or so.
pub struct Viewer { peer: AtomicUsize, doubted: AtomicUsize, heard: AtomicBool }

pub static VIEWER: Viewer = Viewer::new();

impl Viewer {
    const fn new() -> Self { Self { peer: AtomicUsize::new(0), doubted: AtomicUsize::new(0), heard: AtomicBool::new(false) } }
    pub fn arrived(&self, peer: usize) {
        self.doubted.store(0, Ordering::SeqCst);
        self.peer.store(peer, Ordering::SeqCst);
    }
    pub fn left(&self, peer: usize) { let _ = self.peer.compare_exchange(peer, 0, Ordering::SeqCst, Ordering::SeqCst); }
    /// Somebody else says that this peer went.
    pub fn doubt(&self, peer: usize) { self.doubted.store(peer, Ordering::SeqCst); }
    /// Something came from this peer.
    pub fn heard(&self, peer: usize) {
        if self.peer.load(Ordering::SeqCst) == peer { self.heard.store(true, Ordering::SeqCst); }
    }
    /// Whether a viewer is connected; a doubted one, whether something came from it since the last question.
    pub fn watched(&self) -> bool {
        let (peer, heard) = (self.peer.load(Ordering::SeqCst), self.heard.swap(false, Ordering::SeqCst));
        peer != 0 && (heard || self.doubted.load(Ordering::SeqCst) != peer)
    }
}

/// The clocks at one moment. Only the clock of the day can be set; `boot` counts the time asleep, `awake` doesn't.
#[derive(Clone, Copy)]
pub struct Now { day: SystemTime, boot: Duration, awake: Duration }

impl Now {
    pub fn read() -> Self {
        let clock = |id| {
            let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
            unsafe { libc::clock_gettime(id, &mut ts) };
            Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32)
        };
        Self { day: SystemTime::now(), boot: clock(libc::CLOCK_BOOTTIME), awake: clock(libc::CLOCK_MONOTONIC) }
    }
}

/// What a viewer has at least to come back after the computer slept.
const AFTER_SLEEP: Duration = Duration::from_secs(60);
const SLACK: Duration = Duration::from_secs(2);

/// Notes when somebody watched last.
fn note(seen: &Path, at: SystemTime) {
    let _ = std::fs::File::options().write(true).create(true).truncate(false).open(seen).and_then(|file| file.set_modified(at));
}

/// How long nobody has watched, by the session's directory: the last viewer, or the descriptor, which a reconnect
/// request rewrites. A time to come is from before the clock was set back and says nothing.
fn idle_by_files(session_dir: &Path, now: SystemTime) -> Option<Duration> {
    [SEEN, "descriptor.json"].into_iter()
        .filter_map(|name| now.duration_since(std::fs::metadata(session_dir.join(name)).ok()?.modified().ok()?).ok())
        .min()
}

/// Returns when no viewer has been connected for `limit`, or the desktop is gone. A viewer that is connected
/// counts, however quiet the screen is. The worker counts by itself, so setting the clock of the day changes
/// nothing; the note in the session's directory carries the time over to the next worker.
pub async fn abandoned(viewer: &Viewer, session_dir: &Path, desktop: Option<PathBuf>, limit: Duration, every: Duration, clock: impl Fn() -> Now) -> &'static str {
    let seen = session_dir.join(SEEN);
    let mut before: Option<(Now, Duration)> = None;
    loop {
        if desktop.as_ref().is_some_and(|socket| !socket.exists()) { return "its desktop is gone"; }
        if !session_dir.exists() { return "its session was closed"; }
        let now = clock();
        let counted = before.map(|(then, idle)| {
            let passed = now.boot.saturating_sub(then.boot);
            let slept = passed > now.awake.saturating_sub(then.awake) + SLACK;
            if slept { (idle + passed).min(limit.saturating_sub(AFTER_SLEEP)) } else { idle + passed }
        });
        let noted = idle_by_files(session_dir, now.day);
        let idle = if viewer.watched() { Duration::ZERO } else { counted.into_iter().chain(noted).min().unwrap_or_default() };
        if idle >= limit { return "no viewer"; }
        if idle.is_zero() || noted.is_none_or(|noted| noted > idle + SLACK) { note(&seen, now.day - idle); }
        before = Some((now, idle));
        tokio::time::sleep(every).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("appmage-viewer-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("descriptor.json"), "{}").unwrap();
        dir
    }
    const LIMIT: Duration = Duration::from_millis(400);
    const EVERY: Duration = Duration::from_millis(20);
    async fn still(viewer: &Viewer, dir: &Path, desktop: Option<PathBuf>, ms: u64) -> bool {
        tokio::time::timeout(Duration::from_millis(ms), abandoned(viewer, dir, desktop, LIMIT, EVERY, Now::read)).await.is_err()
    }

    #[test]
    fn a_departed_peer_does_not_take_its_successor_along() {
        let viewer = Viewer::new();
        viewer.arrived(1);
        viewer.arrived(2);
        viewer.left(1);
        assert!(viewer.watched());
        viewer.left(2);
        assert!(!viewer.watched());
    }

    /// With the real clocks, and nothing that a slow machine could make too late.
    #[tokio::test]
    async fn a_session_without_a_viewer_ends() {
        let (dir, viewer) = (dir("idle"), Viewer::new());
        viewer.arrived(1);
        assert!(still(&viewer, &dir, None, 900).await, "a connected viewer keeps it");
        viewer.left(1);
        assert_eq!(abandoned(&viewer, &dir, None, LIMIT, EVERY, Now::read).await, "no viewer");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_shared_sessions_end_without_a_viewer() {
        assert_eq!(abandoned_after(Some("shadow")), Some(Duration::from_secs(600)));
        assert_eq!(abandoned_after(Some("input")), Some(Duration::from_secs(120)));
        for private in [Some("virtual"), Some("vm"), Some("spice"), None] { assert_eq!(abandoned_after(private), None, "{private:?}"); }
    }

    /// The clocks of a test: they stand still until they are set. `asleep` is part of `seconds`; `set` is what
    /// somebody added to the clock of the day.
    #[derive(Clone, Copy)]
    struct Time { seconds: u64, asleep: u64, set: i64 }
    struct Clock { start: SystemTime, time: std::sync::Mutex<Time> }
    impl Clock {
        fn new() -> Self { Self { start: SystemTime::now(), time: std::sync::Mutex::new(Time { seconds: 0, asleep: 0, set: 0 }) } }
        fn change(&self, change: impl FnOnce(&mut Time)) { change(&mut self.time.lock().unwrap()) }
        fn now(&self) -> Now {
            let time = *self.time.lock().unwrap();
            let day = self.start + Duration::from_secs(time.seconds);
            let set = Duration::from_secs(time.set.unsigned_abs());
            Now {
                day: if time.set < 0 { day - set } else { day + set },
                boot: Duration::from_secs(1000 + time.seconds),
                awake: Duration::from_secs(1000 + time.seconds - time.asleep),
            }
        }
        /// Whether a worker that runs at this second (since the start) ends the session.
        async fn ends(&self, second: u64, viewer: &Viewer, dir: &Path) -> bool {
            self.change(|time| time.seconds = second);
            let limit = abandoned_after(Some("shadow")).unwrap();
            tokio::time::timeout(Duration::from_millis(60), abandoned(viewer, dir, None, limit, Duration::from_millis(5), || self.now())).await.is_ok()
        }
    }

    #[tokio::test]
    async fn a_shared_screen_ends_after_ten_minutes_without_a_viewer_whatever_its_worker_does() {
        let (dir, clock, viewer) = (dir("shared"), Clock::new(), Viewer::new());
        // Each call is a new worker, as after a restart by systemd; none of them runs for ten minutes.
        assert!(!clock.ends(31, &viewer, &dir).await, "nobody has come yet");
        viewer.arrived(1);
        for second in [900, 4000, 30_000] { assert!(!clock.ends(second, &viewer, &dir).await, "somebody watches a quiet screen"); }
        viewer.left(1);
        for second in [30_031, 30_300, 30_595] { assert!(!clock.ends(second, &viewer, &dir).await, "{second}: not ten minutes yet"); }
        viewer.arrived(2);
        assert!(!clock.ends(30_598, &viewer, &dir).await);
        viewer.left(2);
        assert!(!clock.ends(31_190, &viewer, &dir).await, "coming back starts it anew");
        assert!(clock.ends(31_199, &viewer, &dir).await, "ten minutes after the last viewer");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_reconnect_request_starts_the_time_anew() {
        let (dir, clock, viewer) = (dir("again"), Clock::new(), Viewer::new());
        viewer.arrived(1);
        assert!(!clock.ends(900, &viewer, &dir).await);
        viewer.left(1);
        assert!(!clock.ends(1490, &viewer, &dir).await, "a short break does not end it");
        assert!(clock.ends(1501, &viewer, &dir).await, "the next worker goes on with the same time");
        std::fs::File::options().write(true).open(dir.join("descriptor.json")).unwrap().set_modified(clock.now().day).unwrap();
        assert!(!clock.ends(2090, &viewer, &dir).await, "the request came less than ten minutes ago");
        assert!(clock.ends(2102, &viewer, &dir).await, "nobody came");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_relays_word_that_a_viewer_went_ends_nothing_while_the_viewer_answers() {
        let (dir, clock, viewer) = (dir("doubt"), Clock::new(), Viewer::new());
        viewer.arrived(1);
        assert!(!clock.ends(5, &viewer, &dir).await);
        viewer.doubt(1); // its browser lost the line to the relay, the picture goes on
        for second in (30..3000).step_by(300) {
            viewer.heard(1);
            assert!(!clock.ends(second, &viewer, &dir).await, "{second}: it still answers");
        }
        viewer.arrived(2); // the page was opened again ...
        viewer.doubt(2); // ... and only now comes the word about the one before
        for second in (3030..6000).step_by(300) {
            viewer.heard(2);
            assert!(!clock.ends(second, &viewer, &dir).await, "{second}: the new one answers");
        }
        viewer.heard(1);
        assert!(!clock.ends(6300, &viewer, &dir).await, "nine minutes after its last sign (at 5730)");
        assert!(clock.ends(6340, &viewer, &dir).await, "a phone that is switched off says nothing any more");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_viewer_whose_note_cannot_be_written_still_counts() {
        let (dir, clock, viewer) = (dir("note"), Clock::new(), Viewer::new());
        std::fs::create_dir(dir.join(SEEN)).unwrap(); // nobody can write a note there
        std::fs::File::open(dir.join(SEEN)).unwrap().set_modified(clock.now().day).unwrap();
        viewer.arrived(1);
        clock.change(|time| time.seconds = 5000);
        let limit = Duration::from_secs(600);
        let worker = abandoned(&viewer, &dir, None, limit, Duration::from_millis(5), || clock.now());
        tokio::pin!(worker);
        assert!(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_err());
        viewer.left(1);
        assert!(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_err(), "it was here a moment ago");
        clock.change(|time| time.seconds = 5600);
        assert!(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One worker that runs all the time: whether it has ended the session after each change of the clocks.
    async fn after_each(name: &str, changes: &[fn(&mut Time)]) -> Vec<bool> {
        let (dir, clock, viewer) = (dir(name), Clock::new(), Viewer::new());
        let worker = abandoned(&viewer, &dir, None, Duration::from_secs(600), Duration::from_millis(5), || clock.now());
        tokio::pin!(worker);
        let mut ended = vec![];
        for change in [(|_| {}) as fn(&mut Time)].iter().chain(changes) {
            clock.change(change);
            ended.push(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_ok());
            if ended.last() == Some(&true) { break; }
        }
        let _ = std::fs::remove_dir_all(&dir);
        ended
    }

    #[tokio::test]
    async fn setting_the_clock_neither_ends_a_session_nor_keeps_it() {
        let ahead = after_each("ahead", &[|t| t.seconds = 300, |t| t.set = 86_400, |t| t.seconds = 595, |t| t.seconds = 601]).await;
        assert_eq!(ahead, [false, false, false, false, true]);
        let back = after_each("back", &[|t| t.seconds = 300, |t| t.set = -86_400, |t| t.seconds = 595, |t| t.seconds = 601]).await;
        assert_eq!(back, [false, false, false, false, true]);
        // The worker after it goes on with the same time.
        let (dir, clock, viewer) = (dir("next"), Clock::new(), Viewer::new());
        {
            let worker = abandoned(&viewer, &dir, None, Duration::from_secs(600), Duration::from_millis(5), || clock.now());
            tokio::pin!(worker);
            for change in [(|t| t.seconds = 300) as fn(&mut Time), |t| t.set = 86_400] {
                assert!(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_err());
                clock.change(change);
            }
            assert!(tokio::time::timeout(Duration::from_millis(60), &mut worker).await.is_err());
        }
        assert!(!clock.ends(590, &viewer, &dir).await);
        assert!(clock.ends(605, &viewer, &dir).await);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn after_a_sleep_a_viewer_has_a_minute_to_come_back() {
        let sleep: fn(&mut Time) = |t| { t.seconds += 8 * 3600; t.asleep += 8 * 3600; };
        assert_eq!(after_each("night", &[|t| t.seconds = 590, sleep, |t| t.seconds += 55, |t| t.seconds += 6]).await, [false, false, false, false, true]);
        // A short sleep takes nothing away and gives nothing.
        let nap: fn(&mut Time) = |t| { t.seconds += 100; t.asleep += 100; };
        assert_eq!(after_each("nap", &[|t| t.seconds = 100, nap, |t| t.seconds = 595, |t| t.seconds = 601]).await, [false, false, false, false, true]);
    }

    #[tokio::test]
    async fn a_session_ends_with_its_desktop() {
        let (dir, viewer) = (dir("desktop"), Viewer::new());
        viewer.arrived(1);
        let socket = dir.join("wayland-1");
        std::fs::write(&socket, "").unwrap();
        assert!(still(&viewer, &dir, Some(socket.clone()), 100).await);
        std::fs::remove_file(&socket).unwrap();
        assert_eq!(abandoned(&viewer, &dir, Some(socket), LIMIT, EVERY, Now::read).await, "its desktop is gone");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
