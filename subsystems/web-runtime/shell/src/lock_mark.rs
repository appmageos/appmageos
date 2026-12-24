//! A mark that the compositor holds the screen lock, for the session server (desktop/ScreenLockMark.js): it
//! cannot ask the compositor, and how the lock screen's service ended is forgotten once systemd unloads it.
//! It is a file in the account's runtime folder that names the compositor (process and start time), so one left by
//! an earlier sign-in or a crashed compositor counts for nothing. Any program of the account can remove
//! it, as it can change logind's hint: nothing stronger than that hint may rest on it.

use nix::libc;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

fn path(runtime: &Path) -> PathBuf {
    runtime.join("appmage/screen-locked")
}

fn runtime() -> io::Result<PathBuf> {
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).ok_or_else(|| io::Error::other("XDG_RUNTIME_DIR is not set"))
}

/// The compositor confirmed the lock.
pub fn set() -> io::Result<()> {
    let runtime = runtime()?;
    let display = std::env::var_os("WAYLAND_DISPLAY").unwrap_or_else(|| "wayland-0".into());
    write(&runtime, listener(&runtime.join(display))?)
}

/// Part of unlocking, before the compositor is told: when this process dies in between, the screen is still
/// covered, the lock screen starts again and marks it again. The other order could leave the mark behind on
/// an unlocked desktop.
pub fn clear() -> io::Result<()> {
    remove(&runtime()?)
}

fn remove(runtime: &Path) -> io::Result<()> {
    match std::fs::remove_file(path(runtime)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Whole or not at all, readable by the account only. A link in its place is replaced, never followed.
fn write(runtime: &Path, compositor: i32) -> io::Result<()> {
    let start = start_time(&std::fs::read_to_string(format!("/proc/{compositor}/stat"))?).ok_or_else(|| io::Error::other("the compositor's start time is unknown"))?;
    let path = path(runtime);
    std::fs::create_dir_all(path.parent().unwrap_or(runtime))?;
    let new = path.with_extension(format!("{}.new", std::process::id()));
    let _ = std::fs::remove_file(&new);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&new)?;
    let written = file.write_all(format!("{compositor} {start}\n").as_bytes()).and_then(|()| std::fs::rename(&new, &path));
    if written.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    written
}

/// The process that listens on this socket.
fn listener(socket: &Path) -> io::Result<i32> {
    let stream = UnixStream::connect(socket)?;
    let mut cred = libc::ucred { pid: 0, uid: u32::MAX, gid: 0 };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: getsockopt writes at most `len` bytes into `cred`, a properly sized ucred.
    let rc = unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, &mut cred as *mut libc::ucred as *mut libc::c_void, &mut len) };
    if rc != 0 || cred.pid <= 0 { Err(io::Error::last_os_error()) } else { Ok(cred.pid) }
}

/// Field 22 of `/proc/<pid>/stat`. The name in it may contain spaces and brackets.
fn start_time(stat: &str) -> Option<u64> {
    stat.get(stat.rfind(')')? + 2..)?.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("lock-mark-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(folder.join("appmage")).unwrap();
        folder
    }

    #[test]
    fn names_the_process_behind_the_socket_and_goes_with_the_unlock() {
        let runtime = folder("whole");
        let _socket = std::os::unix::net::UnixListener::bind(runtime.join("wayland-1")).unwrap();
        let me = std::process::id() as i32;
        assert_eq!(listener(&runtime.join("wayland-1")).unwrap(), me);
        write(&runtime, me).unwrap();
        let text = std::fs::read_to_string(path(&runtime)).unwrap();
        let start = start_time(&std::fs::read_to_string("/proc/self/stat").unwrap()).unwrap();
        assert_eq!(text, format!("{me} {start}\n"));
        assert_eq!(std::fs::metadata(path(&runtime)).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(runtime.join("appmage")).unwrap().count(), 1, "no temporary file stays");
        remove(&runtime).unwrap();
        remove(&runtime).unwrap();
        assert!(!path(&runtime).exists());
        std::fs::remove_dir_all(runtime).unwrap();
    }

    #[test]
    fn a_link_in_its_place_is_replaced_not_followed() {
        let runtime = folder("link");
        std::fs::write(runtime.join("other"), "untouched").unwrap();
        symlink(runtime.join("other"), path(&runtime)).unwrap();
        write(&runtime, std::process::id() as i32).unwrap();
        assert_eq!(std::fs::read_to_string(runtime.join("other")).unwrap(), "untouched");
        assert!(std::fs::symlink_metadata(path(&runtime)).unwrap().is_file());
        std::fs::remove_dir_all(runtime).unwrap();
    }

    #[test]
    fn the_start_time_is_found_behind_any_name() {
        assert_eq!(start_time("7 (a) b) S 1 7 7 0 -1 4194304 1 2 3 4 5 6 7 8 20 0 1 0 4242 99 1"), Some(4242));
        assert_eq!(start_time("7 (a"), None);
    }
}
