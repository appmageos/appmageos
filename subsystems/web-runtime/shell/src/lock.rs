use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};
use std::time::Duration;

pub fn run(app: &Application, token: &str) {
    let window = ApplicationWindow::builder()
        .application(app)
        .title("AppMageOS Session Locked")
        .decorated(false)
        .build();

    // Layer shell setup for overlay lock screen
    use gtk4_layer_shell::LayerShell;

    window.init_layer_shell();
    window.set_layer(gtk4_layer_shell::Layer::Overlay);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);

    window.set_anchor(gtk4_layer_shell::Edge::Top, true);
    window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
    window.set_anchor(gtk4_layer_shell::Edge::Left, true);
    window.set_anchor(gtk4_layer_shell::Edge::Right, true);
    window.set_exclusive_zone(-1);

    let content_manager = UserContentManager::new();
    crate::bridge::inject_token(&content_manager, token);
    crate::bridge::inject_dialog_api(&content_manager);

    // Register script message handler for unlocking the session from JavaScript
    content_manager.register_script_message_handler("lock", None);
    let unlock_window = window.clone();
    content_manager.connect_script_message_received(Some("lock"), move |_, js_res| {
        let json_str = js_res.to_string();
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(&json_str) {
            if data["action"].as_str() == Some("unlock") {
                println!("[Lock Shell] Unlock authorized. Releasing keyboard grab.");
                unlock_window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::None);
                unlock_window.set_exclusive_zone(0);
                unlock_window.set_visible(false);
                // app.quit() used to be called here directly -- same class of
                // bug as login.rs's original std::process::exit(0) (confirmed
                // via audit 2026-09-02, not yet observed live for lock/unlock
                // specifically, exercised far less often than login): it
                // bypasses window.connect_close_request() entirely, which is
                // where install_webview_close_teardown() (wired up above)
                // actually runs the correct WebKit shutdown sequence
                // (prepareClose() JS hook, then terminate_webview(), then
                // win.destroy()). window.close() triggers that handler
                // instead; GTK4 apps quit automatically once their last
                // window closes, so no separate app.quit() is needed.
                let window = unlock_window.clone();
                gtk4::glib::timeout_add_local_once(Duration::from_millis(75), move || {
                    window.close();
                });
            }
        }
    });

    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .build();
    crate::supervisor::install_webview_close_teardown(&window, &webview, None);
    crate::bridge::configure_app_webview(&content_manager, &webview);
    crate::bridge::set_initial_background(&webview, false);

    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(app, &content_manager, &webview);

    // The lock screen reloads by itself if its page freezes (the lock stays).
    crate::responsiveness::watch(&webview, "lock", "org.appmage.Lock", crate::responsiveness::Kind::Shell);

    let target_url = "http://localhost:7070/lock";
    webview.load_uri(target_url);

    window.set_child(Some(&webview));
    window.present();
}
