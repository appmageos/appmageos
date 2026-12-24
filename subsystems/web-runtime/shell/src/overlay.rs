use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use webkit6::prelude::*;
use webkit6::{UserContentManager, WebView};

pub fn run(app: &Application, title: &str, url: &str) {
    let window = ApplicationWindow::builder()
        .application(app)
        .title(title)
        .decorated(false)
        .build();
    // Full-screen transparent WebView: GTK's theme background must not show.
    crate::bridge::make_window_transparent(&window);

    use gtk4_layer_shell::LayerShell;

    window.init_layer_shell();
    window.set_layer(gtk4_layer_shell::Layer::Overlay);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::OnDemand);
    window.set_anchor(gtk4_layer_shell::Edge::Top, true);
    window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
    window.set_anchor(gtk4_layer_shell::Edge::Left, true);
    window.set_anchor(gtk4_layer_shell::Edge::Right, true);

    // Close overlay window when it loses focus (defocus). win.close(), not
    // std::process::exit(0) -- confirmed live 2026-09-02 (same bug, same
    // fix, as login.rs) that a hard process kill here doesn't give WebKit's
    // sandboxed WebProcess child a chance to shut down cleanly and it
    // crashes (SIGSEGV/SIGABRT) instead, adding real kernel-side reap-delay
    // overhead on every overlay dismiss. install_webview_close_teardown()
    // below already wires window.close() to a correct sequence (bounded JS
    // prepareClose(), then terminate_webview(), then win.destroy()) --
    // close() through that path instead of bypassing it with a raw exit.
    window.connect_is_active_notify(|win| {
        if !win.is_active() {
            println!("[Overlay Shell] Focus lost. Exiting overlay.");
            win.close();
        }
    });

    let content_manager = UserContentManager::new();
    crate::session_cookie::provide(&content_manager);
    crate::bridge::inject_dialog_api(&content_manager);

    // Register script message handler for closing the overlay from JavaScript
    let window_for_close = window.clone();
    crate::native_bridge::register(&content_manager, "overlay", &crate::native_bridge::system_origins(), move |message| {
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(message) {
            if data["action"].as_str() == Some("close") {
                println!("[Overlay Shell] Close requested. Exiting overlay.");
                window_for_close.close();
            }
        }
    });

    let policies = crate::bridge::default_website_policies();
    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .website_policies(&policies)
        .build();
    crate::supervisor::install_webview_close_teardown(&window, &webview, None);
    crate::bridge::configure_app_webview(&content_manager, &webview, crate::view_profile::Profile::System);
    crate::bridge_policy::lock_to_first_party(&webview);
    crate::bridge::set_initial_background(&webview, true);

    crate::bridge::setup_webview_logging(&webview);
    crate::bridge::setup_dialog_bridge(app, &content_manager, &webview, &crate::native_bridge::system_origins(), crate::bridge::Requester::System);
    crate::responsiveness::watch(&webview, "overlay", "org.appmage.Overlay", crate::responsiveness::Kind::Shell);
    webview.load_uri(url);

    window.set_child(Some(&webview));
    window.present();
}
