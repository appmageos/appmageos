//! The compositor's session lock (`ext-session-lock-v1`) through gtk4-layer-shell, whose Rust crate has no
//! binding for it. While it is held the compositor shows only this process's windows, one per monitor,
//! and sends input only to them. When this process ends without unlocking, every monitor stays covered
//! and input stays off until another process takes the lock and unlocks.

use gtk4::gdk::Monitor;
use gtk4::glib::{self, translate::*};
use gtk4::prelude::*;
use gtk4::ApplicationWindow;
use std::ffi::c_int;

// Exported by the library the gtk4-layer-shell crate links (since 1.1).
unsafe extern "C" {
    fn gtk_session_lock_is_supported() -> c_int;
    fn gtk_session_lock_instance_new() -> *mut glib::gobject_ffi::GObject;
    fn gtk_session_lock_instance_lock(lock: *mut glib::gobject_ffi::GObject) -> c_int;
    fn gtk_session_lock_instance_is_locked(lock: *mut glib::gobject_ffi::GObject) -> c_int;
    fn gtk_session_lock_instance_unlock(lock: *mut glib::gobject_ffi::GObject);
    fn gtk_session_lock_instance_assign_window_to_monitor(
        lock: *mut glib::gobject_ffi::GObject,
        window: *mut gtk4::ffi::GtkWindow,
        monitor: *mut gtk4::gdk::ffi::GdkMonitor,
    );
}

/// Whether the running compositor has the protocol.
pub fn is_supported() -> bool {
    unsafe { gtk_session_lock_is_supported() != 0 }
}

#[derive(Clone)]
pub struct SessionLock(glib::Object);

impl SessionLock {
    pub fn new() -> Self {
        Self(unsafe { from_glib_full(gtk_session_lock_instance_new()) })
    }

    /// Every monitor there is when `lock` is called, and each one that comes later.
    pub fn on_monitor(&self, run: impl Fn(&Monitor) + 'static) {
        self.0.connect_local("monitor", false, move |values| {
            if let Ok(monitor) = values[1].get::<Monitor>() {
                run(&monitor);
            }
            None
        });
    }

    /// The compositor holds the lock: nothing else is on any monitor.
    pub fn on_locked(&self, run: impl Fn() + 'static) {
        self.on("locked", run);
    }

    /// Refused (another program holds the lock), or taken away by the compositor. Not for `unlock`.
    pub fn on_lost(&self, run: impl Fn() + Clone + 'static) {
        self.on("failed", run.clone());
        self.on("unlocked", run);
    }

    fn on(&self, signal: &str, run: impl Fn() + 'static) {
        self.0.connect_local(signal, false, move |_| {
            run();
            None
        });
    }

    pub fn lock(&self) -> bool {
        unsafe { gtk_session_lock_instance_lock(self.0.as_ptr()) != 0 }
    }

    pub fn is_locked(&self) -> bool {
        unsafe { gtk_session_lock_instance_is_locked(self.0.as_ptr()) != 0 }
    }

    /// Gives the session back. The library destroys the lock's windows. The compositor has it when this returns.
    pub fn unlock(&self) {
        unsafe { gtk_session_lock_instance_unlock(self.0.as_ptr()) };
        if let Some(display) = gtk4::gdk::Display::default() {
            display.sync();
        }
    }

    /// Shows `window` as the lock's window on `monitor`. It must not have been shown before; the library
    /// destroys it when the monitor goes.
    pub fn assign(&self, window: &ApplicationWindow, monitor: &Monitor) {
        let window: *mut gtk4::ffi::GtkWindow = window.upcast_ref::<gtk4::Window>().to_glib_none().0;
        unsafe { gtk_session_lock_instance_assign_window_to_monitor(self.0.as_ptr(), window, monitor.to_glib_none().0) };
    }
}
