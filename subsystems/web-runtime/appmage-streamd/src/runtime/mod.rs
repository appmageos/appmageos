pub mod glib_bridge;
pub use glib_bridge::GlibBridge;

/// True when this process runs one session for its own systemd unit (a per-session worker);
/// false in the shared daemon, which serves VM consoles and handed-off sessions. A fatal media
/// error may end the process only in the first case: in the daemon it ended every session.
pub static STANDALONE_SESSION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn standalone_session() -> bool {
    STANDALONE_SESSION.load(std::sync::atomic::Ordering::Relaxed)
}
