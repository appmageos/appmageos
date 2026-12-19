//! A thin, non-blocking inotify wrapper.

use std::ffi::CString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

pub const WATCH_MASK: u32 = libc::IN_CREATE
    | libc::IN_DELETE
    | libc::IN_MOVED_FROM
    | libc::IN_MOVED_TO
    | libc::IN_DELETE_SELF
    | libc::IN_MOVE_SELF
    | libc::IN_ONLYDIR
    | libc::IN_DONT_FOLLOW
    | libc::IN_EXCL_UNLINK;

pub struct Event {
    pub wd: i32,
    pub mask: u32,
    pub name: Vec<u8>,
}

pub struct Inotify {
    fd: i32,
    buf: Vec<u8>,
}

impl Inotify {
    pub fn new() -> io::Result<Inotify> {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Inotify { fd, buf: vec![0u8; 256 * 1024] })
    }

    pub fn fd(&self) -> i32 {
        self.fd
    }

    pub fn add_watch(&self, path: &Path) -> io::Result<i32> {
        let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
        let wd = unsafe { libc::inotify_add_watch(self.fd, c.as_ptr(), WATCH_MASK) };
        if wd < 0 { Err(io::Error::last_os_error()) } else { Ok(wd) }
    }

    pub fn rm_watch(&self, wd: i32) {
        unsafe { libc::inotify_rm_watch(self.fd, wd) };
    }

    /// Every event queued right now (empty when none). Never blocks.
    pub fn read_events(&mut self, out: &mut Vec<Event>) -> io::Result<usize> {
        let start = out.len();
        loop {
            let n = unsafe { libc::read(self.fd, self.buf.as_mut_ptr() as *mut libc::c_void, self.buf.len()) };
            if n < 0 {
                let err = io::Error::last_os_error();
                match err.raw_os_error() {
                    Some(libc::EAGAIN) => break,
                    Some(libc::EINTR) => continue,
                    _ => return Err(err),
                }
            }
            if n == 0 {
                break;
            }
            let n = n as usize;
            let mut off = 0usize;
            let header = std::mem::size_of::<libc::inotify_event>();
            while off + header <= n {
                let ev: libc::inotify_event = unsafe { std::ptr::read_unaligned(self.buf.as_ptr().add(off) as *const libc::inotify_event) };
                let len = ev.len as usize;
                let raw = &self.buf[off + header..off + header + len];
                let end = memchr::memchr(0, raw).unwrap_or(raw.len());
                out.push(Event { wd: ev.wd, mask: ev.mask, name: raw[..end].to_vec() });
                off += header + len;
            }
        }
        Ok(out.len() - start)
    }
}

impl Drop for Inotify {
    fn drop(&mut self) {
        unsafe { libc::close(self.fd) };
    }
}
