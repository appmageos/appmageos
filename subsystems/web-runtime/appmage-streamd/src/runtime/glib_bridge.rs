use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::mpsc;
use std::thread;
use glib::MainContext;
use gstreamer::prelude::*;

thread_local! {
    static CHANNELS: RefCell<HashMap<String, gstreamer_webrtc::WebRTCDataChannel>> = RefCell::new(HashMap::new());
    static SPICE_SESSIONS: RefCell<HashMap<String, glib::Object>> = RefCell::new(HashMap::new());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_registered_channel_is_visible_to_reply_context() {
        let (bridge, _) = GlibBridge::new();
        let worker_bridge = bridge.clone();
        std::thread::spawn(move || {
            gstreamer::init().unwrap();
            let webrtc = gstreamer::ElementFactory::make("webrtcbin").build().unwrap();
            webrtc.set_state(gstreamer::State::Ready).unwrap();
            let channel = webrtc.emit_by_name::<gstreamer_webrtc::WebRTCDataChannel>(
                "create-data-channel", &[&"appmage-auth", &None::<gstreamer::Structure>],
            );
            worker_bridge.register_data_channel("test", "appmage-auth", channel);
            webrtc.set_state(gstreamer::State::Null).unwrap();
        }).join().unwrap();
        assert!(bridge.run_on_glib(|| CHANNELS.with(|channels| {
            channels.borrow().contains_key("test:appmage-auth")
        })));
        bridge.remove_data_channels("test".into());
        assert!(!bridge.run_on_glib(|| CHANNELS.with(|channels| {
            channels.borrow().contains_key("test:appmage-auth")
        })));
    }
}

/// A thread-safe bridge to execute GStreamer and GLib operations
/// on a dedicated GLib MainContext thread.
#[derive(Clone)]
pub struct GlibBridge {
    context: MainContext,
}

impl GlibBridge {
    pub fn new() -> (Self, thread::JoinHandle<()>) {
        let (tx, rx) = mpsc::channel();

        let handle = thread::Builder::new()
            .name("glib-main-loop".to_string())
            .spawn(move || {
                // Use the GLOBAL default main context, not a fresh one. spice-gtk
                // creates its SpiceChannel I/O sources (the coroutines that drive
                // the main-channel handshake and, crucially, the creation of every
                // secondary channel -- Display, Inputs, Cursor, Playback) against
                // whatever `g_main_context_get_thread_default()` / the global
                // default resolves to. On a private MainContext::new() those
                // sources are never iterated, so only the main channel ever
                // appears and the display never streams. Owning the default
                // context here (and pushing it as thread-default) makes both
                // lookups resolve to the loop we actually run.
                let context = MainContext::default();
                let loop_ = glib::MainLoop::new(Some(&context), false);

                tx.send(context.clone())
                    .expect("Failed to send MainContext to caller");

                let _ = context.with_thread_default(|| {
                    loop_.run();
                });
            })
            .expect("Failed to spawn GLib main thread");

        let context = rx.recv().expect("Failed to receive MainContext");
        (Self { context }, handle)
    }

    pub fn context(&self) -> &MainContext {
        &self.context
    }

    /// Register a GStreamer WebRTC DataChannel on the GLib thread
    pub fn register_data_channel(&self, session_id: &str, label: &str, channel: gstreamer_webrtc::WebRTCDataChannel) {
        let key = format!("{}:{}", session_id, label);
        // WebRTC emits on-data-channel from its own worker. Keep registration
        // on the same context as replies, otherwise the thread-local map is empty.
        self.context.invoke(move || CHANNELS.with(|c| {
            c.borrow_mut().insert(key, channel);
        }));
    }

    /// Send a string message over a registered DataChannel from any thread
    pub fn send_data_channel(&self, session_id: String, label: String, text: String) {
        self.context.invoke(move || {
            let key = format!("{}:{}", session_id, label);
            CHANNELS.with(|c| {
                if let Some(ch) = c.borrow().get(&key) {
                    let _ = ch.emit_by_name::<()>("send-string", &[&text]);
                }
            });
        });
    }

    /// Remove all DataChannels associated with a session
    pub fn remove_data_channels(&self, session_id: String) {
        self.context.invoke(move || {
            let prefix = format!("{}:", session_id);
            CHANNELS.with(|c| {
                c.borrow_mut().retain(|k, _| !k.starts_with(&prefix));
            });
        });
    }

    /// Register a SPICE session GObject to keep it alive on the GLib thread.
    /// Note: must be called on the GLib thread (e.g. inside `run_on_glib`).
    pub fn register_spice_session(&self, session_id: String, session: glib::Object) {
        SPICE_SESSIONS.with(|s| {
            s.borrow_mut().insert(session_id, session);
        });
    }

    /// Remove and disconnect a SPICE session GObject from the GLib thread
    pub fn remove_spice_session(&self, session_id: String) {
        self.context.invoke(move || {
            SPICE_SESSIONS.with(|s| {
                s.borrow_mut().remove(&session_id);
            });
        });
    }

    /// Execute a closure synchronously on the GLib MainContext thread.
    pub fn run_on_glib<F, R>(&self, f: F) -> R
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        let (tx, rx) = mpsc::channel();
        self.context.invoke(move || {
            let res = f();
            let _ = tx.send(res);
        });
        rx.recv().expect("Failed to receive GLib execution result")
    }

    /// Await GLib work without blocking a Tokio executor thread. Callers should
    /// keep at most one request outstanding (especially framebuffer copies).
    pub async fn run_on_glib_async<F, R>(&self, f: F) -> Result<R, tokio::sync::oneshot::error::RecvError>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.context.invoke(move || {
            if !tx.is_closed() {
                let _ = tx.send(f());
            }
        });
        rx.await
    }

    /// Schedule a task on the GLib MainContext asynchronously without blocking.
    pub fn dispatch<F>(&self, f: F)
    where
        F: FnOnce() + Send + 'static,
    {
        self.context.invoke(f);
    }
}
