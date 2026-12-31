use gtk4::prelude::*;
use gtk4::{Application, ApplicationWindow};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use webkit6::UserContentManager;
use webkit6::WebView;
use crate::view_profile::Profile;
use webkit6::prelude::*;

thread_local! {
    static NATIVE_DIALOGS: RefCell<HashMap<String, OpenDialog>> = RefCell::new(HashMap::new());
    static APP_WINDOW_STYLE_PROVIDER: RefCell<Option<gtk4::CssProvider>> = RefCell::new(None);
}

/// An open native dialog, and the page that asked for it.
struct OpenDialog {
    view: WebView,
    source: gtk4::glib::WeakRef<WebView>,
}

impl OpenDialog {
    fn cancel(&self) {
        self.view.evaluate_javascript("window.__appmageCancelDialog && window.__appmageCancelDialog();", None, None, None::<&gtk4::gio::Cancellable>, |_| {});
    }
}

/// Who a dialog speaks for, from what the shell knows about the window; the page has no say in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Requester {
    /// One of the system's own pages. Only these may ask for a password.
    System,
    /// An installed app or a web app: its name, and where it comes from.
    App { name: String, from: String },
}

impl Requester {
    /// The request the dialog is made from, or None for one this requester may not make.
    fn vet(&self, mut request: Value) -> Option<Value> {
        let Requester::App { name, from } = self else { return Some(request) };
        let secret = ["password", "sensitive", "transactionalValidation"].iter().any(|field| !matches!(&request[*field], Value::Null | Value::Bool(false)));
        if secret || !matches!(request["type"].as_str(), Some("alert" | "confirm" | "prompt")) {
            return None;
        }
        // The title is always the app's name; what the app wanted there is the first line of its text.
        let wanted = request["title"].as_str().unwrap_or("").trim();
        let message = request["message"].as_str().unwrap_or("");
        let text = if wanted.is_empty() || wanted == name { message.to_string() } else { format!("{wanted}\n\n{message}").trim_end().to_string() };
        request["message"] = json!(text);
        request["title"] = json!(name);
        request["appName"] = json!(name);
        request["purpose"] = json!(from);
        request["scopes"] = Value::Null;
        Some(request)
    }
}

/// The WebView of an open native dialog (dev auth-prompt tooling, dialog_automation.rs).
pub(crate) fn native_dialog_webview(id: &str) -> Option<WebView> {
    NATIVE_DIALOGS.with(|dialogs| dialogs.borrow().get(id).map(|dialog| dialog.view.clone()))
}

/// One shared class/style for every app window's native GTK frame (browser
/// and generic app-shell windows alike): a subtle border, rounded corners,
/// and a soft drop shadow -- exactly the rule the browser window carried on
/// its own before (`window.browser-window { ... }`), just parameterized by
/// theme and shared across every app window instead of browser-only.
const APP_WINDOW_CHROME_CLASS: &str = "appmage-app-window";

fn app_window_chrome_css(is_dark: bool) -> String {
    let (bg, border, shadow) = if is_dark {
        ("#101216", "rgba(255, 255, 255, 0.16)", "rgba(0, 0, 0, 0.65)")
    } else {
        ("#f5f6f8", "rgba(0, 0, 0, 0.14)", "rgba(0, 0, 0, 0.25)")
    };
    format!(
        "window.{APP_WINDOW_CHROME_CLASS} {{ background-color: {bg}; border: 1px solid {border}; border-radius: 10px; box-shadow: 0 18px 40px {shadow}; }}
         window.{APP_WINDOW_CHROME_CLASS}.fullscreen {{ border-width: 0; border-radius: 0; box-shadow: none; }}"
    )
}

/// Registers (once per process) the single display-wide CSS provider that
/// backs every app window's frame, and applies the class to `window`. Safe
/// to call for every window creation -- the provider itself is created only
/// once; later calls just add the shared class to the new window.
pub fn install_app_window_chrome(window: &ApplicationWindow) {
    APP_WINDOW_STYLE_PROVIDER.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            let provider = gtk4::CssProvider::new();
            let is_dark = gtk4::Settings::default()
                .map(|s| s.is_gtk_application_prefer_dark_theme())
                .unwrap_or(true);
            provider.load_from_data(&app_window_chrome_css(is_dark));
            if let Some(display) = gtk4::gdk::Display::default() {
                gtk4::style_context_add_provider_for_display(
                    &display,
                    &provider,
                    gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
                );
            }
            *slot = Some(provider);
        }
    });
    window.add_css_class(APP_WINDOW_CHROME_CLASS);
    // The engine's file and print windows are modal. GTK holds back every window of the same group for them, and
    // without a group of its own an app's window shares one with the panel, the launcher and all other apps.
    gtk4::WindowGroup::new().add_window(window);
}

/// Live-updates every app window's native frame to match the OS theme.
/// Called from the generic `AppMageWindow.control("set-theme", ...)` bridge
/// action (see `setup_window_bridge` in supervisor.rs) -- one shared call
/// site restyles every open window at once, since they all share the one
/// display-wide provider installed by `install_app_window_chrome`.
pub fn set_app_window_theme(is_dark: bool) {
    // The process-wide light/dark preference too, so the next window's
    // pre-navigation background (set_initial_background), the frame provider
    // created for it and the native "Opening application…" loader all follow
    // the OS mode instead of staying dark in light mode.
    if let Some(settings) = gtk4::Settings::default() {
        if settings.is_gtk_application_prefer_dark_theme() != is_dark {
            settings.set_gtk_application_prefer_dark_theme(is_dark);
        }
    }
    APP_WINDOW_STYLE_PROVIDER.with(|cell| {
        if let Some(provider) = cell.borrow().as_ref() {
            provider.load_from_data(&app_window_chrome_css(is_dark));
        }
    });
}

/// Own-process windows (--app-mode: the installer, elevated apps) start in a fresh
/// GTK process whose light/dark preference defaults to light, so the frame and the
/// WebView's pre-navigation background flashed white before the page painted. The
/// launcher already exports the OS mode as APPMAGE_THEME (OSConfigurationService
/// getNativeEnvironmentForUser); follow it, and default to dark (the OS default).
pub fn theme_is_dark_from_env(value: Option<&str>) -> bool {
    !matches!(value.map(|v| v.trim().to_ascii_lowercase()), Some(ref v) if v == "light")
}

pub fn apply_theme_from_env() {
    let is_dark = theme_is_dark_from_env(std::env::var("APPMAGE_THEME").ok().as_deref());
    if let Some(settings) = gtk4::Settings::default() {
        if settings.is_gtk_application_prefer_dark_theme() != is_dark {
            settings.set_gtk_application_prefer_dark_theme(is_dark);
        }
    }
}

#[cfg(test)]
mod theme_env_tests {
    use super::theme_is_dark_from_env;

    #[test]
    fn own_process_windows_follow_the_os_mode_and_default_to_dark() {
        assert!(theme_is_dark_from_env(None));
        assert!(theme_is_dark_from_env(Some("dark")));
        assert!(theme_is_dark_from_env(Some("")));
        assert!(!theme_is_dark_from_env(Some("light")));
        assert!(!theme_is_dark_from_env(Some(" Light ")));
    }
}

/// Class for native windows whose WebView paints everything itself over a
/// transparent backing (native dialogs, full-screen overlay surfaces).
const TRANSPARENT_SURFACE_CLASS: &str = "appmage-transparent-surface";

thread_local! {
    static TRANSPARENT_SURFACE_PROVIDER: RefCell<Option<gtk4::CssProvider>> = RefCell::new(None);
}

/// The background of every transparent window: one clear pixel instead of nothing at all.
///
/// GTK attaches no buffer to a window that has nothing to draw, so the compositor does not show it and it enters no
/// monitor. WebKit draws a page only once its window is on a monitor, so an empty transparent window with a WebView
/// stays off the screen for ever. It went unnoticed because GDK guesses a monitor for a window that is not shown
/// yet: the one at the layout's corner (0,0). When no monitor covers that corner (one stands lower beside another)
/// there is no guess, and the panel and the system overlay never came up.
pub const CLEAR_BACKGROUND: &str = "background-color: transparent; background-image: linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0)); background-size: 1px 1px; background-repeat: no-repeat;";

/// The background of all windows of a process with see-through windows. GTK's own dialogs (the print dialog, its question
/// before a file is replaced, a file chooser) are drawn by GTK alone, so they keep the theme's colour, light or dark:
/// without one their text lies on whatever is behind them.
pub fn window_background_css() -> String {
    format!("window {{ {CLEAR_BACKGROUND} }} window.dialog {{ background-color: @theme_bg_color; background-image: none; }}")
}

fn transparent_surface_css() -> String {
    format!(
        "window.{TRANSPARENT_SURFACE_CLASS} {{ {CLEAR_BACKGROUND} border: none; box-shadow: none; }}"
    )
}

/// Makes a native window's own GTK background transparent, in every shell mode.
///
/// The WebView of such a window has a transparent backing
/// (`set_initial_background(.., true)`), so whatever GTK paints behind it is
/// what shows until, and wherever, the page has not painted. GTK's theme
/// gives every `window` an opaque `@window_bg_color` (Adwaita grey). Only the
/// desktop process overrode that (its display-wide `window { background:
/// transparent }` in desktop::run); the installer and every other
/// `--app-mode` window, the own-process Browser, login, lock and `--overlay`
/// processes did not, so a native dialog from them covered the screen in grey
/// before (and behind) its card (2026-12-16: grey flash on the
/// installer's Wi-Fi password dialog). One provider per process, at
/// application priority so it beats the theme.
pub fn make_window_transparent<W: IsA<gtk4::Widget>>(window: &W) {
    TRANSPARENT_SURFACE_PROVIDER.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            let provider = gtk4::CssProvider::new();
            provider.load_from_data(&transparent_surface_css());
            if let Some(display) = gtk4::gdk::Display::default() {
                gtk4::style_context_add_provider_for_display(
                    &display,
                    &provider,
                    gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
                );
            }
            *slot = Some(provider);
        }
    });
    window.add_css_class(TRANSPARENT_SURFACE_CLASS);
}

/// Sets a deterministic pre-navigation color so WebKit never exposes its
/// default white backing surface while framework CSS is loading.
pub fn set_initial_background(webview: &WebView, transparent: bool) {
    let color = if transparent {
        gtk4::gdk::RGBA::new(0.0, 0.0, 0.0, 0.0)
    } else {
        let is_dark = gtk4::Settings::default()
            .map(|s| s.is_gtk_application_prefer_dark_theme())
            .unwrap_or(true);
        if is_dark {
            // Pitch black -- the WebView's paint-before-HTML color. Anything
            // lighter (was #101216) shows as a "dark bluish" flash between
            // the native loader and the page's own background.
            gtk4::gdk::RGBA::new(0.0, 0.0, 0.0, 1.0)
        } else {
            gtk4::gdk::RGBA::new(0.98, 0.98, 0.99, 1.0)
        }
    };
    webview.set_background_color(&color);
}

pub fn default_website_policies() -> webkit6::WebsitePolicies {
    webkit6::WebsitePolicies::builder()
        .autoplay(webkit6::AutoplayPolicy::Allow)
        .build()
}

/// Applies the interaction policy shared by trusted OS/application chrome.
/// Browser page WebViews intentionally do not use this: webpages retain text
/// selection and route their context-menu model through the browser adapter.
pub fn configure_app_webview(content_manager: &UserContentManager, webview: &WebView, profile: Profile) {
    crate::view_profile::apply(webview, profile);
    configure_app_webview_content(content_manager, webview, profile);
}

fn configure_app_webview_content(content_manager: &UserContentManager, webview: &WebView, profile: Profile) {
    content_manager.add_style_sheet(&webkit6::UserStyleSheet::new(
        r#"
          html, body, body * { -webkit-user-select: none !important; user-select: none !important; }
          input, textarea, select, option,
          [contenteditable="true"], [contenteditable="true"] * {
            -webkit-user-select: text !important;
            user-select: text !important;
          }
        "#,
        webkit6::UserContentInjectedFrames::AllFrames,
        webkit6::UserStyleLevel::User,
        &[],
        &[],
    ));
    // No menu of WebKit's: text fields have ours (EditMenu.js), everything else the app's.
    webview.connect_context_menu(|_, _, _| true);

    // Our own apps (Camera, ...) are not asked; the sign-in and lock screens need nothing (view_profile.rs).
    // Where the person decides, the caller gives the view its gate (site_permissions.rs); WebKit refuses without one.
    if let Some(allow) = profile.permission() {
        webview.connect_permission_request(move |_, request| {
            let paste = profile.may_read_clipboard() && request.is::<webkit6::ClipboardPermissionRequest>();
            if paste || allow { request.allow() } else { request.deny() }
            true
        });
    }
}

/// Every WebKitWebProcess runs in WebKit's bubblewrap sandbox, which does not
/// bind Mesa's disk shader cache (`MESA_SHADER_CACHE_DIR`, set per user by the
/// session scripts under /var/lib/appmage/cache/mesa). Without this each web
/// process recompiles its GL shaders from scratch. Must run before the first
/// WebView is created.
pub fn bind_shader_cache_into_sandbox() {
    let Ok(dir) = std::env::var("MESA_SHADER_CACHE_DIR") else { return };
    if !dir.starts_with('/') || !std::path::Path::new(&dir).is_dir() {
        return;
    }
    if let Some(context) = webkit6::WebContext::default() {
        context.add_path_to_sandbox(&dir, false);
    }
}

/// One line in the session's own log (AGENTS.md §11), never in a folder other accounts share.
pub fn log_info(msg: &str) {
    println!("{}", msg);
}

// get_session_token removed — the runtime is now a transparent reverse proxy.
// No proxy-level session tokens are needed. socket.io connects directly to port 7071.

/// Exposes a small, native loading-surface API to framework applications.
/// The WebView cannot decide readiness from navigation alone: components may
/// still be resolving RPC data after WebKit reports LoadEvent::Finished.
pub fn inject_loader_api(content_manager: &UserContentManager) {
    let script = r#"
        (() => {
          const send = (payload) => {
            try { window.webkit?.messageHandlers?.loader?.postMessage(JSON.stringify(payload)); } catch (_) {}
          };
          window.AppMageLoader = Object.freeze({
            show(options = {}) { send({ action: 'show', ...options }); },
            hide() { send({ action: 'hide' }); },
            configure(options = {}) { send({ action: 'configure', ...options }); }
          });
        })();
    "#;
    content_manager.add_script(&webkit6::UserScript::new(
        script,
        webkit6::UserContentInjectedFrames::TopFrame,
        webkit6::UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
}

/// Injects the AppMageOS dynamic memory optimization API.
pub fn inject_memory_api(content_manager: &UserContentManager) {
    let script = r#"
        (() => {
          const send = (payload) => {
            try { window.webkit?.messageHandlers?.desktop?.postMessage(JSON.stringify(payload)); } catch (_) {}
          };
          window.AppMageMemory = Object.freeze({
            enableOptimization(limitMb = 300) {
              send({ action: 'set_memory_pressure', enabled: true, limitMb, pollInterval: 2.0, conservative: 0.70, strict: 0.85, kill: 0.0 });
              send({ action: 'set_cache_model', model: 'document_viewer' });
            },
            disableOptimization() {
              send({ action: 'set_memory_pressure', enabled: false });
              send({ action: 'set_cache_model', model: 'web_browser' });
            },
            setLimit(limitMb, pollInterval = 2.0) {
              send({ action: 'set_memory_pressure', enabled: true, limitMb, pollInterval, conservative: 0.70, strict: 0.85, kill: 0.0 });
            },
            setCacheModel(model = 'document_viewer') {
              send({ action: 'set_cache_model', model });
            }
          });
        })();
    "#;
    content_manager.add_script(&webkit6::UserScript::new(
        script,
        webkit6::UserContentInjectedFrames::TopFrame,
        webkit6::UserScriptInjectionTime::Start,
        &[],
        &[],
    ));
}

/**
 * Injects the AppMageOS native dialog API into every trusted shell WebView.
 */
pub fn inject_dialog_api(content_manager: &UserContentManager) {
    let user_script = webkit6::UserScript::new(
        dialog_api_script(),
        webkit6::UserContentInjectedFrames::TopFrame,
        webkit6::UserScriptInjectionTime::Start,
        &[],
        &[],
    );
    content_manager.add_script(&user_script);
}

fn dialog_api_script() -> &'static str {
    // The two additions here (theme snapshot, optional
    // translation, request timeout) are all done inside this one shared
    // injected script -- every existing window.AppMageDialog.alert/
    // confirm/prompt call site (~20 files) gets them automatically with
    // zero changes on their end, since they all already funnel through
    // this same request() function. Do NOT change the public shape of
    // alert()/confirm()/prompt()/request() without updating every call
    // site (~20 files use it) -- these three additions
    // were specifically designed to avoid needing that.
    r#"
window.AppMageDialog = window.AppMageDialog || (() => {
  let nextId = 1;
  const pending = new Map();
  // A question a person answers: the longest the dialog host allows (DesktopWindowService caps a
  // transient's deadline at 5 minutes), never a short timer. Found 2026-12-16: the installer's
  // confirmation answered "no" by itself after 30 s while the person was still reading it.
  const REQUEST_TIMEOUT_MS = 300000;
  let modalDepth = 0;
  let restoreFocus = null;
  let bodyWasInert = false;

  // Modal dialogs are separate Wayland surfaces, so the browser cannot make
  // their originating WebView inert. This blocker supplies true per-window
  // modality without disabling the panel, launcher, or other applications.
  function acquireModalBlocker(message = "Waiting for your response…") {
    modalDepth += 1;
    let blocker = document.getElementById("appmage-modal-source-blocker");
    if (!blocker) {
      restoreFocus = document.activeElement;
      bodyWasInert = Boolean(document.body?.inert);
      if (document.body) document.body.inert = true;
      blocker = document.createElement("div");
      blocker.id = "appmage-modal-source-blocker";
      blocker.setAttribute("role", "status");
      blocker.setAttribute("aria-live", "polite");
      // This element exists only to enforce per-window modality. Rendering a
      // second progress card here causes it to bleed through the translucent
      // trusted dialog surface and can stack above native authentication.
      blocker.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:transparent;cursor:default;pointer-events:auto";
      blocker.innerHTML = '<span data-modal-message style="position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap"></span>';
      document.documentElement.append(blocker);
    }
    const label = blocker.querySelector("[data-modal-message]");
    if (label) label.textContent = message;
  }

  function releaseModalBlocker() {
    modalDepth = Math.max(0, modalDepth - 1);
    if (modalDepth) return;
    document.getElementById("appmage-modal-source-blocker")?.remove();
    if (document.body) document.body.inert = bodyWasInert;
    try { restoreFocus?.focus?.({ preventScroll: true }); } catch (e) {}
    restoreFocus = null;
  }
  window.__appmageAcquireModalBlocker = acquireModalBlocker;
  window.__appmageReleaseModalBlocker = releaseModalBlocker;

  window.__appmageDialogResolve = (id, payload) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    if (entry.blocked) releaseModalBlocker();
    if (payload && payload.cancelled) {
      entry.resolve(null);
      return;
    }
    entry.resolve(payload?.validated ? entry.validationValue : (payload ? payload.value : null));
  };

  // Secret validation stays inside the trusted native prompt. The native
  // surface forwards one attempt here, receives only success/error state, and
  // remains open for retry. The password is never returned to application
  // code as the result of the dialog transaction.
  window.__appmageDialogValidate = async (id, secret) => {
    const entry = pending.get(id);
    if (!entry?.validator) return;
    let result;
    try { result = await entry.validator(secret); }
    catch (error) { result = { granted:false, reason:error?.message || "Authentication failed." }; }
    const ok = Boolean(result?.granted && result?.elevationToken);
    if (ok) entry.validationValue = result.elevationToken;
    window.webkit.messageHandlers.appmageDialog.postMessage(JSON.stringify({
      command:"validation-result", id, ok,
      error: ok ? "" : (result?.reason || "Authentication failed.")
    }));
  };

  // Read the CALLER's own live theme, right here in its own page context
  // -- this is what lets the native dialog (rendered in a totally
  // separate WebKit instance with no access to this page's CSS) still
  // match the user's actual theme, without Rust needing to know
  // anything about the theme system itself.
  function snapshotTheme() {
    try {
      const cs = getComputedStyle(document.documentElement);
      const read = (name, fallback) => {
        const v = cs.getPropertyValue(name).trim();
        return v || fallback;
      };
      return {
        mode: document.documentElement.dataset.mode || document.documentElement.dataset.bsTheme || "dark",
        bg: read("--os-surface-bg", null),
        // Real OS convention for overlay panels (quick settings, launcher,
        // etc. -- see assets/themes.css --os-surface-overlay/-blur), not
        // an arbitrary opaque panel color: a translucent background paired
        // with a backdrop blur, so the dialog reads as part of the same
        // visual language as the rest of the desktop's overlays instead of
        // a flat solid card.
        panel: read("--os-surface-overlay", read("--os-surface-panel", read("--bs-body-bg", null))),
        panelBlur: read("--os-surface-overlay-blur", null),
        text: read("--os-text-primary", read("--bs-body-color", null)),
        muted: read("--os-text-muted", null),
        accent: read("--app-accent", read("--os-accent", read("--bs-primary", null))),
        border: read("--os-border-color", read("--bs-border-color", null)),
      };
    } catch (e) {
      return null;
    }
  }

  // Optional: ApplicationClient sets window.__appmageTranslate when a
  // real TranslationManager is available (see core/ApplicationClient.js).
  // Falls back to the raw English label if unavailable (e.g. the
  // greeter, or a page that hasn't finished initializing yet) --
  // strictly additive, never a hard dependency.
  function tx(key, fallback) {
    try {
      if (typeof window.__appmageTranslate === "function") {
        const translated = window.__appmageTranslate(key);
        if (translated && translated !== key) return translated;
      }
      if (window.desktopApp?.translationManager?.t) {
        const translated = window.desktopApp.translationManager.t(key);
        if (translated && translated !== key) return translated;
      }
      if (window.appClient?.tx?.t) {
        const translated = window.appClient.tx.t(key);
        if (translated && translated !== key) return translated;
      }
      if (window.translationManager?.t) {
        const translated = window.translationManager.t(key);
        if (translated && translated !== key) return translated;
      }
    } catch (e) {}
    return fallback;
  }

  function request(payload) {
    return new Promise((resolve, reject) => {
      if (!window.webkit?.messageHandlers?.appmageDialog) {
        reject(new Error("Native dialog bridge is unavailable."));
        return;
      }
      const id = `dialog-${Date.now()}-${nextId++}`;
      const timeoutId = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        if (entry.blocked) releaseModalBlocker();
        window.webkit?.messageHandlers?.appmageDialog?.postMessage?.(JSON.stringify({ command:"cancel-dialog", id }));
        resolve(null);
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timeoutId, validator:typeof payload.validate === "function" ? payload.validate : null, validationValue:null });
      const enriched = { id, theme: snapshotTheme(), ...payload };
      delete enriched.validate;
      if (pending.get(id).validator) enriched.transactionalValidation = true;
      if (!enriched.labels) {
        enriched.labels = {
          primary: payload.type === "confirm" ? tx("Yes", "Yes")
            : (payload.type === "prompt" || payload.type === "prompt-password") ? tx("Continue", "Continue")
            : tx("OK", "OK"),
          secondary: tx("Cancel", "Cancel"),
        };
      } else {
        if (enriched.labels.primary) enriched.labels.primary = tx(enriched.labels.primary, enriched.labels.primary);
        if (enriched.labels.secondary) enriched.labels.secondary = tx(enriched.labels.secondary, enriched.labels.secondary);
      }
      if (enriched.title) enriched.title = tx(enriched.title, enriched.title);
      if (enriched.message) enriched.message = tx(enriched.message, enriched.message);
      // Optional real list and trailing note (DesktopComponentBase dialogs: `items`, `detail`).
      if (Array.isArray(enriched.items)) enriched.items = enriched.items.filter(i => typeof i === "string" && i.trim()).map(i => tx(i, i));
      else delete enriched.items;
      if (enriched.detail) enriched.detail = tx(String(enriched.detail), String(enriched.detail));
      if (payload.type === "prompt-password") enriched.keyboardWords = tx("Keyboard layout: {name}. Click to change.", "Keyboard layout: {name}. Click to change.");
      if (!enriched.dir) enriched.dir = document.documentElement.dir || document.dir || "ltr";
      if (enriched.placeholder) enriched.placeholder = tx(enriched.placeholder, enriched.placeholder);
      const block = () => {
        const entry = pending.get(id);
        if (!entry || entry.blocked) return;
        entry.blocked = true;
        acquireModalBlocker(enriched.busyMessage || tx("Waiting for your response…", "Waiting for your response…"));
      };
      // Ordinary dialogs use the single warm session dialog surface. Secret
      // entry deliberately stays on the native trusted bridge: that WebView
      // is not registered with os-cfg and therefore cannot be automated.
      const sensitive = enriched.password === true || enriched.type === "prompt-password" || enriched.sensitive === true;
      const client = window.appClient || window.desktopApp?.appClient;
      const rpc = client?.rpcClient;
      const socket = rpc?.socket || client?.socket;
      const managed = !sensitive && rpc?.call && socket?.on;
      // The page that hosts the managed dialog (the shell's system
      // overlay, which also hosts Quick Settings' power menu) must not make
      // itself inert: that disabled the dialog's own buttons (no hover, no
      // click) while the scrim covered the screen, so only Escape still
      // reached the overlay. Every other page is blocked as before.
      if (!(managed && window.__appmageHostsManagedDialogs === true)) block();
      if (managed) {
        // OsAppShellBase registers the owning application on the controller;
        // ApplicationClient.config describes the shared server, not that app.
        const sourceAppId = window.__appmageUiController?.runtimeContext?.()?.appId
          || client?.config?.appId || document.documentElement.dataset.appId || "org.appmage.System";
        const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId") || undefined;
        let generation;
        const onResult = result => {
          if (result?.requestId !== id || (generation !== undefined && result?.generation !== generation)) return;
          socket.off?.("transient-surface-result", onResult);
          // Only a pressed button answers. A close without an action
          // (Escape, outside dismissal, timeout, replaced, host gone) carries no
          // `action` and is a cancel: it used to resolve true, so Escape on
          // "Restart?" restarted the machine.
          const answered = typeof result.action === "string" && result.action !== "" && !["cancel", "dismiss"].includes(result.action);
          if (answered) window.__appmageDialogResolve(id, { value: result.payload?.value ?? true });
          else window.__appmageDialogResolve(id, { cancelled: true });
        };
        // Subscribe before opening: a fast cached host can resolve in the same
        // transport turn as the open acknowledgement.
        socket.on("transient-surface-result", onResult);
        rpc.call("DesktopWindowRpc.openTransientSurface", {
          requestId: id, component: "dialog", lane: "modal",
          source: { appId: sourceAppId, windowInstanceId, coordinateSpace: "window" },
          anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
          behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
          props: enriched, deadlineMs: REQUEST_TIMEOUT_MS
        }).then(opened => {
          generation = opened?.generation;
        }).catch(() => { socket.off?.("transient-surface-result", onResult); block(); window.webkit.messageHandlers.appmageDialog.postMessage(JSON.stringify(enriched)); });
        return;
      }
      window.webkit.messageHandlers.appmageDialog.postMessage(JSON.stringify(enriched));
    });
  }

  return {
    alert(message, options = {}) {
      return request({ type: "alert", message, ...options });
    },
    confirm(message, options = {}) {
      return request({ type: "confirm", message, ...options });
    },
    prompt(message, options = {}) {
      return request({ type: "prompt", message, ...options });
    },
    request
  };
})();
"#
}

/**
 * Registers a native AppMageOS dialog bridge. Dialogs are Rust-owned GTK/WebKit
 * overlay windows so ordinary app content cannot impersonate the trusted prompt
 * surface.
 */
pub fn setup_dialog_bridge(
    app: &Application,
    content_manager: &UserContentManager,
    source_webview: &WebView,
    origins: &[String],
    requester: Requester,
) {
    #[cfg(feature = "dev-dialog-automation")]
    crate::dialog_automation::ensure_listener();
    route_script_dialogs(app, source_webview, requester.clone());
    let app = app.clone();
    let source_weak = source_webview.downgrade();
    crate::native_bridge::register(content_manager, "appmageDialog", origins, move |message| {
        let (Ok(request), Some(source)) = (serde_json::from_str::<Value>(message), source_weak.upgrade()) else {
            return;
        };
        let id = request["id"].as_str().unwrap_or("dialog").to_string();
        // A page answers and closes the dialogs it opened, not another window's.
        let own = |dialog: &OpenDialog| requester == Requester::System || dialog.source.upgrade().as_ref() == Some(&source);
        match request["command"].as_str() {
            Some("cancel-dialog") => {
                let only = request["id"].as_str();
                NATIVE_DIALOGS.with(|dialogs| {
                    dialogs.borrow().iter().filter(|(id, dialog)| only.is_none_or(|only| only == *id) && own(dialog)).for_each(|(_, dialog)| dialog.cancel());
                });
            }
            Some("validation-result") => {
                if !NATIVE_DIALOGS.with(|dialogs| dialogs.borrow().get(&id).is_some_and(own)) {
                    return;
                }
                let ok = request["ok"].as_bool().unwrap_or(false);
                #[cfg(feature = "dev-dialog-automation")]
                crate::dialog_automation::record_validation(&id, ok, request["error"].as_str().unwrap_or(""));
                let result = crate::page_text::js(&json!({ "ok": ok, "error": request["error"].as_str().unwrap_or("Authentication failed.") }));
                let script = format!("window.__appmageApplyValidation && window.__appmageApplyValidation({result});");
                NATIVE_DIALOGS.with(|dialogs| {
                    if let Some(dialog) = dialogs.borrow().get(&id) {
                        dialog.view.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                    }
                });
            }
            _ => {
                // An app never takes the place of a dialog somebody else has open.
                let blocked = NATIVE_DIALOGS.with(|dialogs| dialogs.borrow().values().any(|dialog| !own(dialog)));
                let request = if blocked { None } else { requester.vet(request) };
                let Some(request) = request else {
                    eprintln!("[dialog] a request from {requester:?} refused");
                    resolve_dialog(&source, &id, json!({ "cancelled": true }));
                    return;
                };
                // Dismiss any active dialog before opening a new one to prevent stacking
                NATIVE_DIALOGS.with(|dialogs| dialogs.borrow().values().for_each(OpenDialog::cancel));
                show_native_dialog(&app, DialogReply::Page(source), request, &requester);
            }
        }
    });
}

/// Who gets a native dialog's answer: the page that asked through
/// `AppMageDialog.request()` (resolved in its own JS), or a WebKit script
/// dialog (`alert()`/`confirm()`/`prompt()`/`beforeunload`) the page is
/// blocked on until `ScriptDialog::close()`.
enum DialogReply {
    Page(WebView),
    /// `Asking`: until the answer the page isn't "not responding".
    Script(WebView, webkit6::ScriptDialog, #[allow(dead_code)] crate::responsiveness::Asking),
}

impl DialogReply {
    fn answer(self, id: &str, result: Value) {
        match self {
            DialogReply::Page(webview) => resolve_dialog(&webview, id, result),
            DialogReply::Script(_, dialog, _) => answer_script_dialog(&dialog, &result),
        }
    }

    fn source(&self) -> &WebView {
        match self {
            DialogReply::Page(webview) | DialogReply::Script(webview, ..) => webview,
        }
    }
}

/// Closes a dialog, which cancels it, when the window that asked is closed or its page has crashed.
/// A window that is only hidden keeps its dialog.
fn close_with_asker(dialog: &ApplicationWindow, source: &WebView) {
    let close = {
        let dialog = dialog.downgrade();
        move || {
            if let Some(dialog) = dialog.upgrade() {
                dialog.close();
            }
        }
    };
    if let Some(window) = source.root().and_then(|root| root.downcast::<gtk4::Window>().ok()) {
        let close = close.clone();
        window.connect_destroy(move |_| close());
    }
    source.connect_web_process_terminated(move |_, _| close());
}

/// Answers a blocked script dialog from a native dialog result: confirmed
/// unless cancelled; a prompt also gets the typed text (an alert ignores both).
fn answer_script_dialog(dialog: &webkit6::ScriptDialog, result: &Value) {
    let cancelled = result["cancelled"].as_bool().unwrap_or(false);
    match dialog.dialog_type() {
        webkit6::ScriptDialogType::Prompt => {
            // prompt_set_text(NULL) is not exposed; a cancelled prompt
            // returns null to the page through confirm_set_confirmed(false).
            if !cancelled {
                dialog.prompt_set_text(result["value"].as_str().unwrap_or(""));
            }
            dialog.confirm_set_confirmed(!cancelled);
        }
        webkit6::ScriptDialogType::Confirm | webkit6::ScriptDialogType::BeforeUnloadConfirm => {
            dialog.confirm_set_confirmed(!cancelled);
        }
        _ => {}
    }
    dialog.close();
}

/// The native dialog request for one WebKit script dialog. Pure, so the
/// mapping is unit-tested. Labels stay English: the asking page is blocked
/// inside WebKit and cannot reach its translator (first-party code never gets
/// here: the shared client guard and the static test keep it on
/// AppMageDialog, so this path is the safety net and third-party pages').
fn script_dialog_request(kind: &str, message: &str, default_text: &str, title: &str, id: &str) -> Value {
    let title = if title.trim().is_empty() { "AppMageOS" } else { title };
    match kind {
        "beforeunload" => json!({
            "id": id, "type": "confirm", "title": title,
            "message": if message.trim().is_empty() { "Leave this page? Changes you made may not be saved." } else { message },
            "labels": { "primary": "Leave", "secondary": "Stay" },
            "isDestructive": true
        }),
        "confirm" => json!({ "id": id, "type": "confirm", "title": title, "message": message, "labels": { "primary": "OK", "secondary": "Cancel" } }),
        "prompt" => json!({ "id": id, "type": "prompt", "title": title, "message": message, "defaultValue": default_text, "labels": { "primary": "OK", "secondary": "Cancel" } }),
        _ => json!({ "id": id, "type": "alert", "title": title, "message": message, "labels": { "primary": "OK" } }),
    }
}

/// Every first-party WebView, installed app and web app shows `alert()`/`confirm()`/`prompt()`/`beforeunload`
/// through the OS's own themed dialog instead of WebKitGTK's stock GTK one.
/// Returning true and keeping a ref to the ScriptDialog is WebKit's async
/// contract; the page stays blocked until the native dialog answers (same
/// pattern as the Browser's content tabs in browser.rs, which route theirs to
/// the browser chrome instead and never come through here).
pub fn route_script_dialogs(app: &Application, webview: &WebView, requester: Requester) {
    if let Requester::App { name, .. } = &requester {
        name_file_window(webview, name);
    }
    let app = app.clone();
    webview.connect_script_dialog(move |wv, dialog| {
        let kind = match dialog.dialog_type() {
            webkit6::ScriptDialogType::Alert => "alert",
            webkit6::ScriptDialogType::Confirm => "confirm",
            webkit6::ScriptDialogType::Prompt => "prompt",
            webkit6::ScriptDialogType::BeforeUnloadConfirm => "beforeunload",
            _ => "alert",
        };
        // prompt_get_default_text() asserts the type is PROMPT (see browser.rs).
        let default_text = if kind == "prompt" { dialog.prompt_get_default_text().unwrap_or_default().to_string() } else { String::new() };
        let title = match &requester {
            Requester::System => wv.title().map(|t| t.to_string()).unwrap_or_default(),
            Requester::App { name, .. } => name.clone(),
        };
        let id = format!("script-dialog-{}", uuid::Uuid::new_v4());
        let request = script_dialog_request(kind, &dialog.message().unwrap_or_default(), &default_text, &title, &id);
        log_info(&format!("[dialog] {kind}() of a page shown through the OS dialog"));
        let reply = DialogReply::Script(wv.clone(), dialog.clone(), crate::responsiveness::asking(wv));
        match requester.vet(request) {
            Some(request) => show_native_dialog(&app, reply, request, &requester),
            None => reply.answer(&id, json!({ "cancelled": true })),
        }
        true
    });
}

/// The window an app's `<input type=file>` opens has the app's name as its title. WebKitGTK's own says only
/// "Select File", without who asks.
fn name_file_window(webview: &WebView, name: &str) {
    let name = name.to_string();
    webview.connect_run_file_chooser(move |view, request| {
        let dialog = gtk4::FileDialog::builder().title(&name).modal(true).build();
        if let Some(filter) = request.mime_types_filter() {
            let filters = gtk4::gio::ListStore::new::<gtk4::FileFilter>();
            filters.append(&filter);
            dialog.set_filters(Some(&filters));
            dialog.set_default_filter(Some(&filter));
        }
        if let Some(before) = request.selected_files().first() {
            dialog.set_initial_file(Some(&gtk4::gio::File::for_path(before)));
        }
        let parent = view.root().and_downcast::<gtk4::Window>();
        let multiple = request.selects_multiple();
        let request = request.clone();
        let answer = move |files: Vec<gtk4::gio::File>| {
            let paths: Vec<String> = files.iter().filter_map(|file| file.path()?.to_str().map(str::to_string)).collect();
            if paths.is_empty() {
                request.cancel();
            } else {
                request.select_files(&paths.iter().map(String::as_str).collect::<Vec<_>>());
            }
        };
        let never = None::<&gtk4::gio::Cancellable>;
        if multiple {
            dialog.open_multiple(parent.as_ref(), never, move |result| {
                answer(result.map(|files| files.iter::<gtk4::gio::File>().flatten().collect()).unwrap_or_default());
            });
        } else {
            dialog.open(parent.as_ref(), never, move |result| answer(result.into_iter().collect()));
        }
        true
    });
}

fn show_native_dialog(app: &Application, reply: DialogReply, request: Value, requester: &Requester) {
    use gtk4_layer_shell::LayerShell;

    let id = request["id"].as_str().unwrap_or("dialog").to_string();
    let title = request["title"].as_str().unwrap_or("AppMageOS").to_string();
    let message = request["message"].as_str().unwrap_or("").to_string();
    let dialog_type = request["type"].as_str().unwrap_or("alert").to_string();
    let placeholder = request["placeholder"].as_str().unwrap_or("").to_string();
    let password = request["password"]
        .as_bool()
        .unwrap_or(dialog_type == "prompt-password");
    let transactional_validation = request["transactionalValidation"].as_bool().unwrap_or(false);
    // Opt-in: the secondary button is an answer (false), not a cancel (null); see DesktopComponentBase.askDialog.
    let secondary_answers = request["secondaryAnswers"].as_bool().unwrap_or(false);
    let default_value = request["defaultValue"].as_str().unwrap_or("").to_string();
    let purpose = request["purpose"].as_str().unwrap_or("").to_string();
    let app_name = request["appName"].as_str().unwrap_or("AppMageOS").to_string();
    let scopes = request["scopes"].as_array().map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" · ")).unwrap_or_default();
    let show_requester = password || matches!(requester, Requester::App { .. });
    let body = DialogBody::from_request(&request);
    // Theme/labels are read from the CALLER's live page (see
    // snapshotTheme()/tx() in dialog_api_script() above) and passed
    // through the request JSON, since this dialog is a fully separate
    // WebKit instance with no access to the caller's CSS or
    // TranslationManager otherwise. Each falls back to today's
    // hardcoded value if the field is absent/null, so this stays
    // backward compatible with any caller that hasn't picked up the
    // updated bridge script yet.
    let theme = DialogTheme::from_request(&request["theme"]);
    #[cfg(feature = "dev-dialog-automation")]
    let source_uri = match &reply { DialogReply::Page(webview) => webview.uri().map(|u| u.to_string()).unwrap_or_default(), DialogReply::Script(..) => String::new() };
    #[cfg(feature = "dev-dialog-automation")]
    crate::dialog_automation::record_opened(&request, &source_uri);
    let primary_label = request["labels"]["primary"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| default_primary_label(&dialog_type));
    let secondary_label = request["labels"]["secondary"]
        .as_str()
        .unwrap_or("Cancel")
        .to_string();

    let window = ApplicationWindow::builder()
        .application(app)
        .title(&title)
        .decorated(false)
        .default_width(460)
        .default_height(
            if dialog_type == "prompt" || dialog_type == "prompt-password" {
                250
            } else {
                220
            },
        )
        .build();
    // Before the first frame: the WebView below is transparent, so the GTK
    // window's own theme background would otherwise be the whole screen.
    make_window_transparent(&window);

    window.init_layer_shell();
    // Trusted secret prompts sit on Layer::Overlay (matching the shell's
    // launcher/quick-settings surface) so that Wayfire grants keyboard exclusivity
    // directly without lower-tier layer priority conflicts when an overlay is active.
    window.set_layer(gtk4_layer_shell::Layer::Overlay);
    window.set_keyboard_mode(gtk4_layer_shell::KeyboardMode::Exclusive);
    window.set_anchor(gtk4_layer_shell::Edge::Top, true);
    window.set_anchor(gtk4_layer_shell::Edge::Bottom, true);
    window.set_anchor(gtk4_layer_shell::Edge::Left, true);
    window.set_anchor(gtk4_layer_shell::Edge::Right, true);
    window.set_exclusive_zone(-1);

    let content_manager = UserContentManager::new();

    // Transactional validation only exists for page requests.
    close_with_asker(&window, reply.source());
    let source_view = reply.source().downgrade();
    let source_page = match &reply { DialogReply::Page(webview) => Some(webview.clone()), DialogReply::Script(..) => None };
    // Answered exactly once: by the dialog's result, or as cancelled when its
    // window goes away some other way (a script dialog must never leave its
    // page blocked).
    let view_slot: Rc<RefCell<gtk4::glib::WeakRef<WebView>>> = Rc::default();
    let reply_holder: Rc<RefCell<Option<DialogReply>>> = Rc::new(RefCell::new(Some(reply)));
    {
        let reply_holder = reply_holder.clone();
        let id_on_destroy = id.clone();
        let view_on_destroy = view_slot.clone();
        window.connect_destroy(move |_| {
            if let Some(reply) = reply_holder.borrow_mut().take() {
                #[cfg(feature = "dev-dialog-automation")]
                crate::dialog_automation::record_closed(&id_on_destroy, &json!({ "cancelled": true }));
                reply.answer(&id_on_destroy, json!({ "cancelled": true }));
            }
            forget_dialog(&id_on_destroy, &view_on_destroy);
        });
    }
    let id_clone = id.clone();
    let transactional_clone = transactional_validation;
    let win_holder: Rc<RefCell<Option<ApplicationWindow>>> =
        Rc::new(RefCell::new(Some(window.clone())));
    let win_holder_clone = win_holder.clone();
    let own_view = view_slot.clone();
    // The dialog's own document has no address, so its origin is "null"; it is the only document here.
    crate::native_bridge::register(
        &content_manager,
        "appmageDialogResult",
        &["null".to_string()],
        move |message| {
            let result = serde_json::from_str::<Value>(message)
                .unwrap_or_else(|_| json!({ "cancelled": true }));
            // The keyboard layout under the password field: asked for, or its button was pressed.
            if let Some(ask) = result["keyboard"].as_str() {
                let (next, view) = (ask == "next", own_view.borrow().upgrade());
                gtk4::glib::spawn_future_local(async move {
                    let shown = crate::page_text::js(&crate::keyboard_layout::active(next).await);
                    if let Some(view) = view {
                        view.evaluate_javascript(&format!("window.__appmageKeyboard && window.__appmageKeyboard({shown});"), None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                    }
                });
                return;
            }
            if transactional_clone && result["attempt"].as_bool() == Some(true) {
                let secret = result["value"].as_str().unwrap_or("");
                let script = format!(
                    "window.__appmageDialogValidate && window.__appmageDialogValidate({}, {});",
                    crate::page_text::js(&id_clone),
                    crate::page_text::js(secret)
                );
                if let Some(source) = source_page.as_ref() {
                    #[cfg(feature = "dev-dialog-automation")]
                    crate::dialog_automation::record_attempt(&id_clone);
                    source.evaluate_javascript(&script, None, None, None::<&gtk4::gio::Cancellable>, |_| {});
                }
                return;
            }
            #[cfg(feature = "dev-dialog-automation")]
            crate::dialog_automation::record_closed(&id_clone, &result);
            if let Some(reply) = reply_holder.borrow_mut().take() {
                reply.answer(&id_clone, result);
            }
            forget_dialog(&id_clone, &own_view);
            if let Some(win) = win_holder_clone.borrow_mut().take() {
                if win.is_layer_window() {
                    crate::desktop_keys::set_mode(&win, gtk4_layer_shell::KeyboardMode::None);
                }
                win.close();
            }
        },
    );

    let policies = default_website_policies();
    let webview = WebView::builder()
        .user_content_manager(&content_manager)
        .website_policies(&policies)
        .build();
    *view_slot.borrow_mut() = webview.downgrade();
    NATIVE_DIALOGS.with(|dialogs| { dialogs.borrow_mut().insert(id.clone(), OpenDialog { view: webview.clone(), source: source_view }); });
    crate::supervisor::install_webview_close_teardown(&window, &webview, None);
    configure_dialog_webview(&webview, password);
    // Must be transparent, not opaque -- this sets the
    // WebView's own native backing layer, which sits underneath all CSS
    // regardless of what the stylesheet says. With this at alpha=1.0,
    // dialog_html()'s rgba()/backdrop-filter values had nothing
    // transparent left to actually blend with, so the panel/mask always
    // rendered fully solid no matter what the CSS specified (confirmed
    // live 2026-08-19/22: real theme colors/blur render correctly once
    // this is transparent).
    set_initial_background(&webview, true);

    webview.load_html(
        &dialog_html_answering(
            &title,
            &message,
            &dialog_type,
            &placeholder,
            &default_value,
            password,
            show_requester,
            &theme,
            &primary_label,
            &secondary_label,
            &purpose,
            &app_name,
            &scopes,
            transactional_validation,
            secondary_answers,
            &body,
        ),
        Some("about:blank"),
    );
    window.set_child(Some(&webview));
    window.present();
    webview.grab_focus();
}

/// Takes a closed dialog off the list, unless another one has its id by now.
fn forget_dialog(id: &str, view: &RefCell<gtk4::glib::WeakRef<WebView>>) {
    let view = view.borrow().upgrade();
    NATIVE_DIALOGS.with(|dialogs| {
        let mut dialogs = dialogs.borrow_mut();
        if view.is_none() || dialogs.get(id).map(|dialog| &dialog.view) == view.as_ref() {
            dialogs.remove(id);
        }
    });
}

/// What is left of WebKit's own menu in a dialog's text field, which has no page code of ours for one:
/// a password field only takes a paste.
fn dialog_menu_keeps(action: webkit6::ContextMenuAction, password: bool) -> bool {
    use webkit6::ContextMenuAction as Action;
    match action {
        Action::Paste => true,
        Action::Cut | Action::Copy | Action::SelectAll => !password,
        _ => false,
    }
}

/// The dialog's view shows the shell's own text and a field: no media, no permission, and a menu only in the field.
fn configure_dialog_webview(webview: &WebView, password: bool) {
    crate::view_profile::apply(webview, Profile::Dialog);
    webview.connect_context_menu(move |_, menu, hit| {
        if !hit.context_is_editable() { return true; }
        for item in menu.items() {
            if !dialog_menu_keeps(item.stock_action(), password) { menu.remove(&item); }
        }
        menu.n_items() == 0
    });
    webview.connect_permission_request(|_, request| {
        request.deny();
        true
    });
}

fn resolve_dialog(source_webview: &WebView, id: &str, result: Value) {
    let script = format!(
        "window.__appmageDialogResolve && window.__appmageDialogResolve({}, {});",
        crate::page_text::js(id),
        crate::page_text::js(&result)
    );
    source_webview.evaluate_javascript(
        &script,
        None,
        None,
        None::<&gtk4::gio::Cancellable>,
        |_| {},
    );
}

/// Mirrors the caller's live --os-*/--bs-* theme, snapshotted
/// client-side by snapshotTheme() in dialog_api_script() and passed
/// through the request JSON. Every field falls back to today's original
/// hardcoded value (this struct's Default) when the request doesn't
/// supply it, so old/incomplete callers still render exactly as before.
struct DialogTheme {
    dark: bool,
    bg: String,
    panel: String,
    panel_blur: String,
    text: String,
    muted: String,
    accent: String,
    border: String,
}

impl Default for DialogTheme {
    fn default() -> Self {
        DialogTheme {
            dark: true,
            bg: "rgba(24, 24, 24, 0.96)".to_string(),
            // Matches assets/themes.css's own --os-surface-overlay
            // default (rgba(0,0,0,0.95) for dark theme) + blur(20px) --
            // translucent-with-blur, not a flat opaque card, consistent
            // with every other overlay in the OS.
            panel: "rgba(24, 24, 24, 0.90)".to_string(),
            panel_blur: "blur(20px)".to_string(),
            text: "#f6f6f6".to_string(),
            muted: "#b8b8b8".to_string(),
            accent: "#e64612".to_string(),
            border: "rgba(255,255,255,0.10)".to_string(),
        }
    }
}

impl DialogTheme {
    fn from_request(value: &Value) -> Self {
        let d = DialogTheme::default();
        let field = |key: &str, fallback: &str| -> String {
            value[key]
                .as_str()
                .and_then(crate::page_text::style_value)
                .unwrap_or(fallback)
                .to_string()
        };
        let dark = value["mode"].as_str().map(|m| m != "light").unwrap_or(d.dark);
        DialogTheme {
            dark,
            bg: field("bg", &d.bg),
            panel: field("panel", &d.panel),
            panel_blur: field("panelBlur", &d.panel_blur),
            text: field("text", &d.text),
            muted: field("muted", &d.muted),
            accent: field("accent", &d.accent),
            border: field("border", &d.border),
        }
    }
}

/// The optional parts of a dialog's text after its message, the same as the session dialog
/// (OsUnifiedDialog): a real list (`items`, hanging indent) and a trailing note (`detail`),
/// plus the caller page's text direction.
#[derive(Default)]
struct DialogBody {
    items: Vec<String>,
    detail: String,
    rtl: bool,
    destructive: bool,
    /// The words on the keyboard layout's button, with `{name}` for the layout.
    keyboard_words: String,
}

impl DialogBody {
    fn from_request(request: &Value) -> Self {
        DialogBody {
            items: request["items"]
                .as_array()
                .map(|items| items.iter().filter_map(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
                .unwrap_or_default(),
            detail: request["detail"].as_str().unwrap_or("").trim().to_string(),
            rtl: request["dir"].as_str() == Some("rtl"),
            destructive: request["isDestructive"].as_bool() == Some(true) || request["type"].as_str() == Some("destructive"),
            keyboard_words: request["keyboardWords"].as_str().filter(|words| words.contains("{name}")).unwrap_or("Keyboard layout: {name}. Click to change.").to_string(),
        }
    }

    fn list_html(&self) -> String {
        if self.items.is_empty() {
            return String::new();
        }
        let items: String = self.items.iter().map(|item| format!("<li>{}</li>", crate::page_text::html(item))).collect();
        format!("<ul class=\"list\">{}</ul>", items)
    }

    fn detail_html(&self) -> String {
        if self.detail.is_empty() {
            String::new()
        } else {
            format!("<p class=\"detail\">{}</p>", crate::page_text::html(&self.detail))
        }
    }
}

fn default_primary_label(dialog_type: &str) -> String {
    match dialog_type {
        "confirm" => "Yes",
        "prompt" | "prompt-password" => "Continue",
        _ => "OK",
    }
    .to_string()
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(test), allow(dead_code))]
fn dialog_html(
    title: &str,
    message: &str,
    dialog_type: &str,
    placeholder: &str,
    default_value: &str,
    password: bool,
    show_requester: bool,
    theme: &DialogTheme,
    primary_label: &str,
    secondary_label: &str,
    purpose: &str,
    app_name: &str,
    scopes: &str,
    transactional_validation: bool,
) -> String {
    dialog_html_answering(
        title, message, dialog_type, placeholder, default_value, password, show_requester, theme,
        primary_label, secondary_label, purpose, app_name, scopes, transactional_validation, false,
        &DialogBody::default(),
    )
}

/// `dialog_html` for a request that opted in to `secondaryAnswers`: the secondary
/// button answers false instead of cancelling (DesktopComponentBase.askDialog).
#[allow(clippy::too_many_arguments)]
fn dialog_html_answering(
    title: &str,
    message: &str,
    dialog_type: &str,
    placeholder: &str,
    default_value: &str,
    password: bool,
    show_requester: bool,
    theme: &DialogTheme,
    primary_label: &str,
    secondary_label: &str,
    purpose: &str,
    app_name: &str,
    scopes: &str,
    transactional_validation: bool,
    secondary_answers: bool,
    body: &DialogBody,
) -> String {
    let show_input = dialog_type == "prompt" || dialog_type == "prompt-password";
    let secondary_button = if dialog_type == "alert" {
        "".to_string()
    } else {
        format!(
            "<button class=\"secondary\" id=\"cancel\">{}</button>",
            crate::page_text::html(secondary_label)
        )
    };
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let color_scheme = if theme.dark { "dark" } else { "light" };
    let input_html = if show_input {
        let input_type = if password { "password" } else { "text" };
        let input_tag = format!(
            "<input id=\"dialog-input\" type=\"{}\" placeholder=\"{}\" value=\"{}\" autocomplete=\"off\" autofocus>",
            input_type,
            crate::page_text::html(placeholder),
            crate::page_text::html(default_value)
        );
        if password {
            // Every trusted password prompt in AppMageOS (admin elevation,
            // Wi-Fi auth, etc.) renders through this one dialog -- adding the
            // reveal toggle and caps lock indicator here fixes it everywhere at once
            // instead of each caller needing its own.
            format!(
                "<div class=\"input-wrap\">\
                   {}\
                   <div class=\"input-trailing-icons\">\
                     <div id=\"dialog-caps-lock\" class=\"caps-lock-indicator hidden\" title=\"Caps Lock is ON\" aria-label=\"Caps Lock is ON\">\
                       <svg viewBox=\"0 0 24 24\" width=\"18\" height=\"18\"><path fill=\"currentColor\" d=\"M12 2L4 10h5v8h6v-8h5L12 2zm-3 18h6v2H9v-2z\"/></svg>\
                     </div>\
                     <button type=\"button\" id=\"dialog-input-toggle\" class=\"password-toggle-btn\" aria-label=\"Show password\" title=\"Show password\" tabindex=\"-1\">\
                       <svg class=\"eye-show-icon\" viewBox=\"0 0 24 24\" width=\"18\" height=\"18\"><path fill=\"currentColor\" d=\"M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z\"/></svg>\
                       <svg class=\"eye-hide-icon hidden\" viewBox=\"0 0 24 24\" width=\"18\" height=\"18\"><path fill=\"currentColor\" d=\"M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.44-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z\"/></svg>\
                     </button>\
                   </div>\
                 </div>\
                 <button type=\"button\" id=\"dialog-keyboard\" class=\"keyboard-layout\" hidden></button>",
                input_tag
            )
        } else {
            input_tag
        }
    } else {
        "".to_string()
    };
    let trust_html = if show_requester {
        format!("<div class=\"trust\"><span class=\"shield\">◆</span><div><strong>{}</strong><small>{}</small><small>{}</small></div></div>", crate::page_text::html(app_name), crate::page_text::html(purpose), crate::page_text::html(scopes))
    } else { String::new() };
    let transactional = if transactional_validation { "true" } else { "false" };
    let secondary_answers = if secondary_answers { "true" } else { "false" };

    format!(
        r#"<!DOCTYPE html>
<html dir="{dir}">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-{nonce}'; script-src 'nonce-{nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style nonce="{nonce}">
    :root {{
      color-scheme: {color_scheme};
      --bg: {bg};
      --panel: {panel};
      --panel-blur: {panel_blur};
      --text: {text};
      --muted: {muted};
      --accent: {accent};
      --border: {border};
    }}
    html, body {{
      margin: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      /* The dimmed page behind; the card above it is opaque. */
      background: rgba(0,0,0,0.5);
      -webkit-backdrop-filter: blur(6px);
      backdrop-filter: blur(6px);
      /* The scrim fades in with the card instead of popping in a frame before it. */
      animation: appmage-dialog-scrim-in 140ms ease-out both;
      font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--text);
      user-select: none;
    }}
    body {{
      display: grid;
      place-items: center;
      padding: 16px;
      box-sizing: border-box;
    }}
    .card {{
      --pad: 24px;
      --icon: 40px;
      --gap: 16px;
      width: min(520px, 100%);
      max-height: calc(100vh - 32px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-sizing: border-box;
      /* Fully opaque: the theme's (possibly translucent) panel colour over the colour scheme's
         own opaque canvas, so the page behind never shows through the text. */
      background: linear-gradient(var(--panel), var(--panel)), Canvas;
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: 0 24px 80px rgba(0,0,0,0.45);
      opacity: 0;
      transform: scale(0.96) translateY(4px);
      animation: appmage-dialog-in 140ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }}
    @keyframes appmage-dialog-in {{
      to {{ opacity: 1; transform: scale(1) translateY(0); }}
    }}
    @keyframes appmage-dialog-scrim-in {{
      from {{ background-color: transparent; -webkit-backdrop-filter: blur(0); backdrop-filter: blur(0); }}
    }}
    @media (prefers-reduced-motion: reduce) {{
      html, body, .card {{ animation-duration: 1ms; }}
    }}
    .main {{
      display: grid;
      grid-template-columns: var(--icon) minmax(0, 1fr);
      column-gap: var(--gap);
      align-items: start;
      padding: 20px var(--pad) 22px;
      overflow: auto;
    }}
    .copy {{ min-width: 0; max-width: 62ch; }}
    .trust {{ display:flex;gap:10px;align-items:flex-start;margin:14px 0 0;padding:11px 12px;border:1px solid var(--border);border-radius:10px;background:color-mix(in srgb,var(--accent) 9%,transparent); }}
    .trust .shield {{color:var(--accent);font-size:15px}} .trust div{{display:grid;gap:2px}} .trust strong{{font-size:12px}} .trust small{{font-size:11px;color:var(--muted);overflow-wrap:anywhere}}
    .icon {{
      width: var(--icon);
      height: var(--icon);
      border-radius: 10px;
      display: grid;
      place-items: center;
      background: color-mix(in srgb, var(--accent) 14%, transparent);
      color: var(--accent);
      font-size: 20px;
      font-weight: 700;
    }}
    h1 {{
      /* The first line sits on the icon's centre; a long title wraps below it. */
      display: flex;
      align-items: center;
      min-height: var(--icon);
      margin: 0;
      font-size: 17px;
      line-height: 1.3;
      font-weight: 650;
      letter-spacing: -0.01em;
      overflow-wrap: anywhere;
    }}
    p, .list {{
      margin: 6px 0 0;
      color: var(--muted);
      font-size: 14px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }}
    p {{
      white-space: pre-wrap;
    }}
    p:empty {{ display: none; }}
    /* A real list: each item wraps under its own text (hanging indent), not under the bullet. */
    .list {{
      display: grid;
      gap: 6px;
      margin-top: 10px;
      padding: 0;
      padding-inline-start: 1.25em;
      list-style: disc outside;
    }}
    .list li {{ padding-inline-start: 0.2em; }}
    .list li::marker {{ color: var(--accent); }}
    p.detail {{ margin-top: 12px; }}
    input {{
      width: 100%;
      margin: 14px 0 0;
      height: 42px;
      box-sizing: border-box;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: rgba(0,0,0,0.24);
      color: var(--text);
      padding: 0 12px;
      font-size: 15px;
      outline: none;
      -webkit-user-select: none;
    }}
    input:focus {{
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(230,70,18,0.20);
    }}
    .input-wrap {{ position: relative; margin: 14px 0 0; display: flex; align-items: center; }}
    .input-wrap input {{ width: 100%; margin: 0; padding-inline-end: 76px; }}
    .input-trailing-icons {{
      position: absolute;
      inset-inline-end: 6px;
      inset-block-start: 50%;
      transform: translateY(-50%);
      display: flex;
      align-items: center;
      gap: 6px;
      z-index: 2;
      pointer-events: none;
    }}
    .caps-lock-indicator {{
      color: #f59e0b;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      transition: opacity 0.15s ease;
    }}
    .caps-lock-indicator.hidden {{ display: none !important; }}
    .password-toggle-btn {{
      width: 32px;
      height: 32px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      pointer-events: auto;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: background 0.15s ease, color 0.15s ease;
    }}
    .password-toggle-btn:hover {{ background: rgba(255,255,255,0.08); color: var(--text); }}
    .keyboard-layout {{ margin: 8px 0 0; padding: 5px 10px; border: 1px solid var(--border); border-radius: 8px; background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; transition: background 0.15s ease; }}
    .keyboard-layout[hidden] {{ display: none !important; }}
    .keyboard-layout:hover {{ background: color-mix(in srgb, var(--text) 16%, transparent); }}
    .keyboard-layout:focus-visible {{ outline: 2px solid var(--accent); outline-offset: 2px; }}
    .password-toggle-btn .hidden {{ display: none !important; }}
    input[type="password"]::-webkit-caps-lock-indicator {{ display: none !important; }}
    input[type="password"]::-ms-reveal, input[type="password"]::-ms-clear {{ display: none !important; }}
    .validation-error {{ margin:8px 0 0;color:light-dark(#b3261e,#ff7b86);font-size:12px;line-height:1.35; }}
    .validation-progress {{ margin:8px 0 0;display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px; }}
    /* The author stylesheet's display:flex otherwise overrides WebKit's
       user-agent [hidden] rule and leaks elevation-only progress into every
       ordinary confirmation dialog. */
    .validation-error[hidden], .validation-progress[hidden] {{ display:none !important; }}
    .validation-progress::before {{ content:"";inline-size:13px;block-size:13px;border:2px solid currentColor;border-inline-end-color:transparent;border-radius:50%;animation:validation-spin .7s linear infinite; }}
    @keyframes validation-spin {{ to {{ transform:rotate(360deg); }} }}
    @media(prefers-reduced-motion:reduce) {{ .validation-progress::before {{ animation:none; }} }}
    button:disabled {{ opacity:.55;cursor:wait; }}
    .actions {{
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      align-items: center;
      gap: 10px;
      padding: 14px var(--pad);
      border-top: 1px solid var(--border);
    }}
    .actions button {{
      min-width: 96px;
      height: 38px;
      box-sizing: border-box;
      border: 1px solid transparent;
      border-radius: 999px;
      padding: 0 18px;
      font: inherit;
      font-size: 14px;
      font-weight: 550;
      color: white;
      cursor: pointer;
    }}
    button.primary {{
      background: var(--accent);
    }}
    button.secondary {{
      background: color-mix(in srgb, var(--text) 10%, transparent);
      border-color: var(--border);
      color: var(--text);
    }}
    /* One clean focus ring, no glow around it. */
    button:focus {{ outline: none; }}
    .actions button:focus-visible {{ outline: 2px solid var(--accent); outline-offset: 2px; }}
    @media (max-width: 420px) {{
      .card {{ --pad: 18px; --icon: 36px; --gap: 12px; }}
      .actions button {{ flex: 1 1 auto; }}
    }}
    button:active {{
      transform: scale(0.98);
    }}
  </style>
</head>
<body>
  <main class="card" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
    <div class="main">
      <div class="icon" aria-hidden="true">!</div>
      <div class="copy">
        <h1 id="dialog-title">{}</h1>
        <p>{}</p>
        {list}
        {detail}
        {}
        {}
        <div class="validation-error" id="validation-error" role="alert" hidden></div>
        <div class="validation-progress" id="validation-progress" role="status" aria-live="polite" hidden>Checking password…</div>
      </div>
    </div>
    <div class="actions">
      {}
      <button class="primary" id="ok">{}</button>
    </div>
  </main>
  <script nonce="{nonce}">
    const input = document.getElementById('dialog-input');
    if (input && input.type === 'password') {{
      input.addEventListener('copy', event => event.preventDefault());
      input.addEventListener('cut', event => event.preventDefault());
      input.addEventListener('dragstart', event => event.preventDefault());
    }}
    const checkCapsLock = e => {{
      const caps = document.getElementById('dialog-caps-lock');
      if (caps && e.getModifierState) {{
        caps.classList.toggle('hidden', !e.getModifierState('CapsLock'));
      }}
    }};
    if (input) {{
      input.addEventListener('keydown', checkCapsLock);
      input.addEventListener('keyup', checkCapsLock);
      input.addEventListener('focus', checkCapsLock);
      input.addEventListener('blur', () => {{
        document.getElementById('dialog-caps-lock')?.classList.add('hidden');
      }});
    }}
    const toggle = document.getElementById('dialog-input-toggle');
    if (toggle && input) {{
      const eyeShow = toggle.querySelector('.eye-show-icon');
      const eyeHide = toggle.querySelector('.eye-hide-icon');
      toggle.addEventListener('click', () => {{
        const isPassword = input.type === 'password';
        input.type = isPassword ? 'text' : 'password';
        if (eyeShow && eyeHide) {{
          eyeShow.classList.toggle('hidden', isPassword);
          eyeHide.classList.toggle('hidden', !isPassword);
        }}
        toggle.setAttribute('aria-label', isPassword ? 'Hide password' : 'Show password');
        toggle.setAttribute('title', isPassword ? 'Hide password' : 'Show password');
        input.focus();
      }});
    }}
    const transactional = {transactional};
    const primary = document.getElementById('ok');
    const validationError = document.getElementById('validation-error');
    const validationProgress = document.getElementById('validation-progress');
    let validating = false;
    function finish(payload) {{
      window.webkit.messageHandlers.appmageDialogResult.postMessage(JSON.stringify(payload));
    }}
    function submit() {{
      if (validating) return;
      const value = input ? input.value : true;
      if (transactional) {{
        validating = true; primary.disabled = true;
        if (input) input.disabled = true; validationError.hidden = true; validationProgress.hidden = false;
        finish({{ attempt:true, value }});
      }} else finish({{ value, cancelled:false }});
    }}
    window.__appmageApplyValidation = result => {{
      if (result?.ok) {{ finish({{ validated:true, cancelled:false }}); return; }}
      validating = false; primary.disabled = false; validationProgress.hidden = true;
      if (input) {{ input.disabled = false; input.value = ''; input.focus(); }}
      validationError.textContent = result?.error || 'Authentication failed.';
      validationError.hidden = false;
    }};
    // The keyboard layout the password is typed with, and a click for the next one. Read again after a
    // key that can change it (the switch key is the compositor's, so no key press says so here).
    const keyboard = document.getElementById('dialog-keyboard');
    if (keyboard) {{
      const words = {keyboard_words};
      window.__appmageKeyboard = state => {{
        keyboard.hidden = !state;
        if (state) keyboard.textContent = words.replace('{{name}}', () => state.name);
      }};
      keyboard.addEventListener('mousedown', event => event.preventDefault());
      keyboard.addEventListener('click', () => {{ finish({{ keyboard: 'next' }}); input.focus(); }});
      document.addEventListener('keyup', event => {{ if (event.key.length > 1 || event.metaKey) finish({{ keyboard: 'read' }}); }});
      finish({{ keyboard: 'read' }});
    }}
    window.__appmageCancelDialog = () => finish({{ value:null, cancelled:true }});
    primary.addEventListener('click', submit);
    const cancel = document.getElementById('cancel');
    const secondaryAnswers = {secondary_answers};
    const destructive = {destructive};
    if (cancel) cancel.addEventListener('click', () => finish(secondaryAnswers ? {{ value: false, cancelled: false }} : {{ value: null, cancelled: true }}));
    document.addEventListener('keydown', e => {{
      if (e.key === 'Escape') finish({{ value: null, cancelled: true }});
      // On a button, Enter presses that button; nothing destructive starts from an Enter elsewhere.
      if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON' && (!destructive || document.activeElement === input)) submit();
    }});
    if (input) setTimeout(() => input.focus(), 50);
    else if (destructive) setTimeout(() => cancel?.focus(), 50);
  </script>
</body>
</html>"#,
        crate::page_text::html(title),
        crate::page_text::html(message),
        trust_html,
        input_html,
        secondary_button,
        crate::page_text::html(primary_label),
        nonce = nonce,
        list = body.list_html(),
        detail = body.detail_html(),
        dir = if body.rtl { "rtl" } else { "ltr" },
        transactional = transactional,
        secondary_answers = secondary_answers,
        destructive = crate::page_text::js(&body.destructive),
        keyboard_words = crate::page_text::js(&body.keyboard_words),
        color_scheme = color_scheme,
        bg = theme.bg,
        panel = theme.panel,
        panel_blur = theme.panel_blur,
        text = theme.text,
        muted = theme.muted,
        accent = theme.accent,
        border = theme.border,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_dialogs_map_to_os_dialog_requests() {
        let alert = script_dialog_request("alert", "Saved", "", "Notes", "x1");
        assert_eq!(alert["type"], "alert");
        assert_eq!(alert["title"], "Notes");
        assert!(alert["labels"]["secondary"].is_null(), "an alert has no cancel");
        let confirm = script_dialog_request("confirm", "Delete it?", "", "", "x2");
        assert_eq!(confirm["type"], "confirm");
        assert_eq!(confirm["title"], "AppMageOS");
        let prompt = script_dialog_request("prompt", "Name?", "draft", "App", "x3");
        assert_eq!(prompt["type"], "prompt");
        assert_eq!(prompt["defaultValue"], "draft");
        let leave = script_dialog_request("beforeunload", "", "", "App", "x4");
        assert_eq!(leave["type"], "confirm");
        assert_eq!(leave["labels"]["primary"], "Leave");
        assert_eq!(leave["isDestructive"], true);
        // Untrusted page text is still escaped by the dialog itself.
        let html = dialog_html("t", "<img src=x onerror=alert(1)>", "confirm", "", "", false, false, &DialogTheme::default(), "OK", "Cancel", "", "", "", false);
        assert!(!html.contains("<img src=x"));
    }

    #[test]
    fn a_dialog_of_gtk_has_a_background_in_every_process_with_clear_windows() {
        let css = window_background_css();
        assert!(css.contains("window.dialog { background-color: @theme_bg_color; background-image: none; }"), "{css}");
        for source in [include_str!("desktop.rs"), include_str!("browser_process.rs")] {
            assert!(!source.contains("CLEAR_BACKGROUND"), "use window_background_css(): it keeps the dialogs' background");
            assert!(source.contains("window_background_css()"));
        }
    }

    /// WebKitGTK's stock GTK dialog must never show for our pages. Every
    /// WebView that gets the dialog bridge (component windows, layer surfaces, native app
    /// windows, installed apps, login/lock) routes its script dialogs, and so does the Browser
    /// chrome; the Browser's content tabs keep routing theirs to the chrome.
    /// Found 2026-12-16: a native dialog from the installer (its own --app-mode process)
    /// showed GTK's grey window background over the whole screen before its card painted.
    /// Every process that can open a native dialog must make that window transparent itself,
    /// not rely on the desktop process's display-wide `window` rule.
    #[test]
    fn native_dialog_window_is_transparent_before_it_is_presented() {
        let bridge = include_str!("bridge.rs");
        let show = &bridge[bridge.find("fn show_native_dialog(").unwrap()..];
        let show = &show[..show.find("\nfn resolve_dialog(").unwrap()];
        let transparent = show.find("make_window_transparent(&window)").expect("native dialog window must be made transparent");
        assert!(transparent < show.find("window.present()").unwrap(), "transparent before the first frame");
        assert!(show.contains("set_initial_background(&webview, true)"), "and its WebView backing stays transparent");
        let css = transparent_surface_css();
        assert!(css.starts_with(&format!("window.{TRANSPARENT_SURFACE_CLASS} ")));
        assert!(css.contains("background-color: transparent"));
        assert!(css.contains(CLEAR_BACKGROUND), "clear, but never nothing at all: GTK would not show the window");
        // Full-screen overlay processes have the same transparent WebView over a GTK window.
        let overlay = include_str!("overlay.rs");
        assert!(overlay.find("make_window_transparent(&window)").unwrap() < overlay.find("window.present()").unwrap());
    }

    #[test]
    fn native_dialog_scrim_fades_in_with_its_card() {
        let html = dialog_html("t", "m", "prompt-password", "", "", true, true, &DialogTheme::default(), "OK", "Cancel", "", "", "", false);
        assert!(html.contains("animation: appmage-dialog-scrim-in 140ms ease-out both;"));
        assert!(html.contains("@keyframes appmage-dialog-scrim-in {"));
        assert!(html.contains("from { background-color: transparent;"));
    }

    #[test]
    fn every_first_party_webview_routes_script_dialogs() {
        let bridge = include_str!("bridge.rs");
        let setup = &bridge[bridge.find("pub fn setup_dialog_bridge(").unwrap()..];
        let setup = &setup[..setup.find("\nenum DialogReply").unwrap()];
        assert!(setup.contains("route_script_dialogs(app, source_webview, requester.clone())"), "setup_dialog_bridge must route script dialogs");
        for (name, text) in [
            ("desktop.rs", include_str!("desktop.rs")),
            ("supervisor.rs", include_str!("supervisor.rs")),
            ("overlay.rs", include_str!("overlay.rs")),
            ("login.rs", include_str!("login.rs")),
            ("browser_process.rs", include_str!("browser_process.rs")),
        ] {
            // desktop.rs: a web app's or an Experience's window has the script dialogs only, by its own branch.
            let extra = usize::from(name == "desktop.rs");
            assert_eq!(
                text.matches("WebView::builder()").count(),
                text.matches("setup_dialog_bridge(").count() + text.matches("bridge::route_script_dialogs(").count() - extra,
                "{name}: a WebView without the dialog bridge would show WebKit's stock dialogs"
            );
        }
        // No dialog can show over the session lock: a question there is answered at once.
        assert!(include_str!("lock.rs").contains("webview.connect_script_dialog("));
        let browser = include_str!("browser.rs");
        assert!(browser.contains("content_wv.connect_script_dialog("), "content tabs keep their chrome-side dialogs");
    }

    #[test]
    fn dialog_api_script_exposes_expected_bridge() {
        let script = dialog_api_script();

        assert!(script.contains("window.AppMageDialog"));
        assert!(script.contains("appmageDialog"));
        assert!(script.contains("__appmageDialogResolve"));
        assert!(script.contains("__appmageDialogValidate"));
        assert!(script.contains("transactionalValidation"));
        assert!(script.contains("cancel-dialog"));
        assert!(script.contains("__appmageAcquireModalBlocker"));
        assert!(script.contains("appmage-modal-source-blocker"));
        assert!(script.contains("confirm(message"));
        assert!(script.contains("prompt(message"));
    }

    #[test]
    fn a_dialogs_text_field_has_a_menu_and_a_password_only_takes_a_paste() {
        use webkit6::ContextMenuAction as Action;
        let kept = |password| [Action::Cut, Action::Copy, Action::Paste, Action::SelectAll, Action::InspectElement, Action::Reload, Action::Unicode]
            .into_iter().filter(|action| dialog_menu_keeps(*action, password)).collect::<Vec<_>>();
        assert_eq!(kept(true), [Action::Paste]);
        assert_eq!(kept(false), [Action::Cut, Action::Copy, Action::Paste, Action::SelectAll]);
    }

    #[test]
    fn a_password_dialog_shows_the_keyboard_layout_and_a_text_prompt_does_not() {
        let password = dialog_html("t", "m", "prompt-password", "", "", true, true, &DialogTheme::default(), "OK", "Cancel", "", "", "", false);
        assert!(password.contains("id=\"dialog-keyboard\" class=\"keyboard-layout\" hidden"), "hidden until there is a layout to change to");
        assert!(password.contains("finish({ keyboard: 'next' })"));
        assert!(!dialog_html("t", "m", "prompt", "", "", false, false, &DialogTheme::default(), "OK", "Cancel", "", "", "", false).contains("id=\"dialog-keyboard\""));
        assert_eq!(DialogBody::from_request(&json!({ "keyboardWords": "விசைப்பலகை: {name}" })).keyboard_words, "விசைப்பலகை: {name}");
        assert!(DialogBody::from_request(&json!({})).keyboard_words.contains("{name}"));
    }

    #[test]
    fn transactional_password_dialog_retries_inline() {
        let theme = DialogTheme::default();
        let html = dialog_html(
            "Administrator Privileges", "Authenticate", "prompt-password", "Password", "", true, true,
            &theme, "Unlock", "Cancel", "Manage storage", "Settings", "storage.manage", true,
        );
        assert!(html.contains("const transactional = true"));
        assert!(html.contains("__appmageApplyValidation"));
        assert!(html.contains("input.value = ''"));
        assert!(html.contains("validationError.hidden = false"));
        assert!(html.contains("validationProgress.hidden = false"));
        assert!(html.contains("Checking password…"));
        assert!(html.contains("if (e.key === 'Escape')"));
        assert!(html.contains("if (validating) return"));
    }

    #[test]
    fn ordinary_dialog_hides_elevation_only_status() {
        let theme = DialogTheme::default();
        let html = dialog_html(
            "Log Out", "Are you sure?", "confirm", "", "", false, false,
            &theme, "Yes", "Cancel", "", "AppMageOS", "", false,
        );
        assert!(html.contains("validation-progress\" id=\"validation-progress\" role=\"status\" aria-live=\"polite\" hidden"));
        assert!(html.contains(".validation-error[hidden], .validation-progress[hidden] { display:none !important; }"));
        assert!(html.contains("const transactional = false"));
    }

    #[test]
    fn dialog_html_escapes_untrusted_text() {
        let theme = DialogTheme::default();
        let html = dialog_html(
            "<Admin>",
            "<script>alert('x')</script>",
            "prompt",
            "\"Password\"",
            "a&b",
            true, true,
            &theme,
            "Continue",
            "Cancel",
            "",
            "AppMageOS",
            "",
            false,
        );

        assert!(html.contains("&lt;Admin&gt;"));
        assert!(html.contains("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;"));
        assert!(html.contains("&quot;Password&quot;"));
        assert!(html.contains("a&amp;b"));
        assert!(html.contains("type=\"password\""));
        assert!(!html.contains("<script>alert"));
    }

    #[test]
    fn a_theme_value_is_a_style_value_or_the_default() {
        let theme = DialogTheme::from_request(&json!({
            "bg": "red } </style><b id=\"extra\">x</b>", "panel": "rgba(1, 2, 3, 0.5)", "text": "#fff; background: red", "panelBlur": 7,
        }));
        let html = dialog_html("t", "m", "confirm", "", "", false, false, &theme, "OK", "Cancel", "", "", "", false);
        assert!(!html.contains("id=\"extra\""));
        assert!(html.contains("--panel: rgba(1, 2, 3, 0.5);"));
        assert_eq!((theme.bg.as_str(), theme.text.as_str()), (DialogTheme::default().bg.as_str(), DialogTheme::default().text.as_str()));
    }

    #[test]
    fn an_app_is_named_by_the_shell_and_never_asks_for_a_secret() {
        let app = Requester::App { name: "Notes".into(), from: "From the App Store".into() };
        let asked = json!({ "type": "prompt", "title": "T", "message": "M", "appName": "AppMageOS", "purpose": "Settings", "scopes": ["all"] });
        let shown = app.vet(asked.clone()).unwrap();
        assert_eq!((shown["appName"].as_str(), shown["purpose"].as_str()), (Some("Notes"), Some("From the App Store")));
        assert!(shown["scopes"].is_null());
        assert_eq!((shown["title"].as_str(), shown["message"].as_str()), (Some("Notes"), Some("T\n\nM")));
        for title in [Value::Null, json!(""), json!("Notes")] {
            let shown = app.vet(json!({ "type": "alert", "title": title, "message": "M" })).unwrap();
            assert_eq!((shown["title"].as_str(), shown["message"].as_str()), (Some("Notes"), Some("M")));
        }
        assert_eq!(app.vet(json!({ "type": "alert", "title": "AppMageOS" })).unwrap()["message"], "AppMageOS");
        assert_eq!(Requester::System.vet(asked.clone()), Some(asked.clone()));
        for (field, value) in [("password", json!(true)), ("password", json!("yes")), ("sensitive", json!(true)), ("transactionalValidation", json!(true)), ("type", json!("prompt-password")), ("type", Value::Null)] {
            let mut request = asked.clone();
            request[field] = value;
            assert_eq!(app.vet(request.clone()), None, "{field}");
            assert!(Requester::System.vet(request).is_some());
        }
        let html = dialog_html("T", "M", "prompt", "", "", false, true, &DialogTheme::default(), "OK", "Cancel", "From the App Store", "Notes", "", false);
        assert!(html.contains("<strong>Notes</strong><small>From the App Store</small>"));
    }

    #[test]
    fn the_dialog_document_loads_and_runs_nothing_but_its_own() {
        let html = dialog_html("t", "m", "confirm", "", "", false, false, &DialogTheme::default(), "OK", "Cancel", "", "", "", false);
        let nonce = html.split("script-src 'nonce-").nth(1).unwrap().split('\'').next().unwrap().to_string();
        assert!(html.contains("default-src 'none'"));
        assert_eq!(html.matches("<script").count(), html.matches(&format!("<script nonce=\"{nonce}\">")).count());
        assert_eq!(html.matches("<style").count(), html.matches(&format!("<style nonce=\"{nonce}\">")).count());
        assert!(!html.contains("style=\"") && !html.contains(" onclick="));
        let source = include_str!("bridge.rs");
        let show = &source[source.find("fn show_native_dialog(").unwrap()..source.find("fn resolve_dialog(").unwrap()];
        assert!(show.contains("configure_dialog_webview(&webview, password)") && !show.contains("configure_app_webview("));
    }

    #[test]
    fn a_dialog_goes_with_the_window_or_page_that_asked() {
        let source = include_str!("bridge.rs");
        let show = &source[source.find("fn show_native_dialog(").unwrap()..source.find("fn resolve_dialog(").unwrap()];
        assert!(show.contains("close_with_asker(&window, reply.source())"));
        assert!(show.contains("reply.answer(&id_on_destroy, json!({ \"cancelled\": true }))"), "a closed dialog must count as cancelled");
    }

    #[test]
    fn alert_dialog_has_no_cancel_button_or_input() {
        let theme = DialogTheme::default();
        let html = dialog_html("Notice", "Done", "alert", "", "", false, false, &theme, "OK", "Cancel", "", "AppMageOS", "", false);

        assert!(!html.contains("id=\"cancel\""));
        assert!(!html.contains("<input id=\"dialog-input\""));
        assert!(html.contains(">OK</button>"));
    }

    #[test]
    fn secondary_button_answers_false_only_when_the_caller_opts_in() {
        let theme = DialogTheme::default();
        let cancel_js = "finish(secondaryAnswers ? { value: false, cancelled: false } : { value: null, cancelled: true })";
        let plain = dialog_html("Delete?", "Sure?", "confirm", "", "", false, false, &theme, "Delete", "Cancel", "", "AppMageOS", "", false);
        assert!(plain.contains("const secondaryAnswers = false;"));
        assert!(plain.contains(cancel_js));
        let asked = dialog_html_answering("Continue?", "a\n• b", "confirm", "", "", false, false, &theme, "Sign in", "Continue without", "", "AppMageOS", "", false, true, &DialogBody::default());
        assert!(asked.contains("const secondaryAnswers = true;"));
        assert!(asked.contains(">Continue without</button>"));
        // Escape stays a dismissal either way.
        assert!(asked.contains("if (e.key === 'Escape') finish({ value: null, cancelled: true });"));
        assert!(asked.contains("white-space: pre-wrap;"), "a message's lines are kept");
    }

    /// Enter on Cancel cancels, and a destructive question opens on Cancel.
    #[test]
    fn native_dialog_never_starts_a_destructive_action_by_accident() {
        let theme = DialogTheme::default();
        let html = |request: Value| dialog_html_answering("Delete?", "x", "confirm", "", "", false, false, &theme, "Delete", "Cancel", "", "", "", false, false, &DialogBody::from_request(&request));
        let risky = html(json!({ "isDestructive": true }));
        assert!(risky.contains("const destructive = true;"));
        assert!(risky.contains("else if (destructive) setTimeout(() => cancel?.focus(), 50);"));
        assert!(risky.contains("document.activeElement?.tagName !== 'BUTTON'"));
        assert!(html(json!({})).contains("const destructive = false;"));
    }

    /// The fallback page matches the session
    /// dialog. A real list with a hanging indent (not "•" lines), a trailing note, an opaque card,
    /// one content edge and the caller's text direction.
    #[test]
    fn native_dialog_renders_items_and_detail_like_the_session_dialog() {
        let theme = DialogTheme::default();
        let request = json!({
            "items": ["One <b>bold</b> thing", "  ", 7, "Two & more"],
            "detail": "You can sign in <later>.",
            "dir": "rtl",
        });
        let body = DialogBody::from_request(&request);
        assert_eq!(body.items, vec!["One <b>bold</b> thing".to_string(), "Two & more".to_string()], "only non-empty strings");
        let html = dialog_html_answering("Continue?", "If you continue:", "confirm", "", "", false, false, &theme, "Sign <in>", "Continue without", "", "AppMageOS", "", false, true, &body);
        assert!(html.contains("<ul class=\"list\"><li>One &lt;b&gt;bold&lt;/b&gt; thing</li><li>Two &amp; more</li></ul>"));
        assert!(html.contains("<p class=\"detail\">You can sign in &lt;later&gt;.</p>"));
        assert!(html.find("If you continue:").unwrap() < html.find("<ul class=\"list\">").unwrap());
        assert!(html.find("<ul class=\"list\">").unwrap() < html.find("<p class=\"detail\">").unwrap());
        assert!(html.contains("padding-inline-start: 1.25em;"), "wrapped items hang under their own text");
        assert!(html.contains("<html dir=\"rtl\">"));
        assert!(html.contains(">Sign &lt;in&gt;</button>"), "the primary label is escaped too");
        // Opaque card: the panel colour over the canvas, no see-through blur card.
        assert!(html.contains("background: linear-gradient(var(--panel), var(--panel)), Canvas;"));
        assert!(!html.contains("backdrop-filter: var(--panel-blur)"));
        // One content edge: no 56px hand-indented rows.
        assert!(!html.contains("56px"));

        // A message-only dialog is unchanged in content and has no list or note.
        let plain = dialog_html("Log Out", "Are you sure?", "confirm", "", "", false, false, &theme, "Yes", "Cancel", "", "AppMageOS", "", false);
        assert!(plain.contains("<p>Are you sure?</p>"));
        assert!(!plain.contains("<ul class=\"list\">"));
        assert!(!plain.contains("<p class=\"detail\">"));
        assert!(plain.contains("<html dir=\"ltr\">"));
    }

    #[test]
    fn a_page_that_did_not_load_is_logged_without_what_was_opened() {
        assert_eq!(super::own_page("http://localhost:7070/browser?initialUrl=https://private.example/#x").as_deref(), Some("/browser"));
        assert_eq!(super::own_page("http://127.0.0.1:7070/desktop#a").as_deref(), Some("/desktop"));
        for site in ["https://private.example/path?q=1", "http://localhost.example/x", "http://notes.localhost:7070/x", "file:///mnt/usb/letter.html"] {
            assert_eq!(super::own_page(site), None, "{site}");
        }
    }

    #[test]
    fn dialog_api_script_waits_for_the_person_not_a_short_timer() {
        let script = dialog_api_script();
        let ms: u64 = script.split("const REQUEST_TIMEOUT_MS = ").nth(1).unwrap()
            .split(';').next().unwrap().trim().parse().unwrap();
        assert_eq!(ms, 300_000, "a person reading a confirmation must not be answered 'no' by a timer");
    }

    #[test]
    fn dialog_api_script_carries_items_detail_and_direction() {
        let script = dialog_api_script();
        assert!(script.contains("enriched.items = enriched.items.filter(i => typeof i === \"string\" && i.trim()).map(i => tx(i, i));"));
        assert!(script.contains("enriched.detail = tx(String(enriched.detail), String(enriched.detail));"));
        assert!(script.contains("enriched.dir = document.documentElement.dir"));
    }
}

/// Which of our own pages an address is: its path, without the query, which can hold what the person opened. None for a site.
fn own_page(address: &str) -> Option<String> {
    let rest = address.strip_prefix("http://")?;
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let name = host.split(':').next().unwrap_or_default();
    (name == "localhost" || name == "127.0.0.1").then(|| format!("/{}", path.split(['?', '#']).next().unwrap_or_default()))
}

/// Logs a page that did not load: one of ours by its path, any other only as that. The console and the developer tools are the profile's (view_profile.rs).
pub fn setup_webview_logging(webview: &WebView) {
    webview.connect_load_failed(|_, event, failed, error| {
        match own_page(failed) {
            Some(page) => eprintln!("[WebView Error] {page} did not load ({event:?}): {error}"),
            None => eprintln!("[WebView Error] a site's page did not load ({event:?})"),
        }
        false
    });
}
