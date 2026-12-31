import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const readSharedSource = rel => fs.readFileSync(path.join(appRoot, "../system-ui-server", rel), "utf8");
const readSource = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("OsBrowserBus encapsulates typed commands and event subscriptions", async () => {
  const { OsBrowserBus } = await import("../src/client/OsBrowserBus.js");
  const bus = new OsBrowserBus();

  let receivedUrl = null;
  const unsubscribe = bus.on("tab:url", (data) => {
    receivedUrl = data.url;
  });

  bus.emit("tab:url", { tabId: "tab_1", url: "https://duckduckgo.com" });
  assert.equal(receivedUrl, "https://duckduckgo.com");

  unsubscribe();
  bus.emit("tab:url", { tabId: "tab_1", url: "https://github.com" });
  assert.equal(receivedUrl, "https://duckduckgo.com");
});

test("OsBrowserBus correlates native acknowledgements with command requests", async () => {
  const listeners = new Map();
  let posted = null;
  const previousWindow = globalThis.window;
  globalThis.window = {
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(callback);
    },
    webkit: {
      messageHandlers: {
        browser: {
          postMessage(message) {
            posted = JSON.parse(message);
          },
        },
      },
    },
  };

  try {
    const { OsBrowserBus } = await import(`../src/client/OsBrowserBus.js?ack=${Date.now()}`);
    const bus = new OsBrowserBus();
    const response = bus.request("reload", { tabId: "tab_1" }, 1000);
    assert.equal(posted.action, "reload");
    assert.equal(posted.tabId, "tab_1");
    assert.match(posted.requestId, /^browser-/);

    for (const callback of listeners.get("browser:ack") || []) {
      callback({ detail: { ok: true, requestId: posted.requestId, status: "accepted" } });
    }
    assert.deepEqual(await response, { ok: true, requestId: posted.requestId, status: "accepted" });
  } finally {
    globalThis.window = previousWindow;
  }
});

test("warm windows apply the profile seed before revealing at map", () => {
  const source = readSource("../../shell/src/browser.rs");
  assert.match(source, /window\.connect_map[\s\S]*?header_seed\([\s\S]*?set_size_request\(-1, seed\)[\s\S]*?set_opacity\(1\.0\)/);
  assert.match(source, /"set_chrome_height" =>[\s\S]*?remember_header_height\(/);
});

test("first measured reveal logs elapsed time once from native map", () => {
  const source = readSource("../../shell/src/browser.rs");
  assert.match(source, /window\.connect_map[\s\S]*?std::time::Instant::now\(\)/);
  assert.match(source, /"set_chrome_height" =>[\s\S]*?rows\.set_opacity\(1\.0\)[\s\S]*?mapped_at\.take\(\)[\s\S]*?elapsed\(\).as_millis\(\)[\s\S]*?g_debug!/);
});

test("the bootstrap allocation stays transparent until measurement or recovery", () => {
  const source = readSource("../../shell/src/browser.rs");
  assert.match(source, /content_box\.set_opacity\(0\.0\)[\s\S]+root\.set_child\(Some\(&content_box\)\)/);
  assert.match(source, /"set_chrome_height" => [\s\S]*?header_row\.set_size_request\(-1, h\);[\s\S]*?rows\.set_opacity\(1\.0\)/);
  assert.match(source, /rows\.opacity\(\) == 0\.0[\s\S]*?g_warning!/);
  assert.match(source, /timeout_add_local_once\(std::time::Duration::from_secs\(5\)[\s\S]*?fallback_rows\.upgrade\(\)[\s\S]*?rows\.set_opacity\(1\.0\)/);
});

test("shrinking the header from 125 to 97 ignores the previous WebView natural height", () => {
  const source = readSource("../../shell/src/browser.rs");
  assert.match(source, /header_row = Overlay::new\(\)/);
  assert.match(source, /header_row\.add_overlay\(chrome_webview\)/);
  assert.match(source, /header_row\.set_measure_overlay\(chrome_webview, false\)/);
  assert.match(source, /chrome_webview\.set_valign\(gtk4::Align::Fill\)/);
  assert.doesNotMatch(source, /chrome_webview\.set_size_request|chrome_height_view\.set_size_request/);
});

test("native browser keeps the measured header and page in one flow and destroys every content WebView", () => {
  const source = readSource("../../shell/src/browser.rs");

  assert.match(source, /GtkBox::new\(Orientation::Vertical/);
  assert.match(source, /Overlay::new/);
  assert.match(source, /content_box\.append\(&header_row\)[\s\S]+content_box\.append\(&tab_stack\)/);
  assert.doesNotMatch(source, /top_spacer|chrome_height_spacer|root\.add_overlay\(chrome_webview\)/);
  assert.match(source, /root\.connect_destroy/);
  assert.match(source, /webview\.terminate_web_process\(\)/);
  assert.match(source, /install_webview_close_teardown\(window, chrome_webview, Some\(end_pages\)\)/);
  assert.match(source, /terminate_browser_tabs/);
  const supervisor = readSource("../../shell/src/supervisor.rs");
  assert.match(supervisor, /install_webview_close_teardown/);
  assert.match(supervisor, /close\(\) \{/);
  const desktop = readSource("../../shell/src/desktop.rs");
  assert.doesNotMatch(desktop, /connect_close_request/);
  assert.match(desktop, /Window closing; removing registry entry/);
  assert.match(desktop, /close_cleanup/);
  assert.match(source, /set_camera_capture_state\(webkit6::MediaCaptureState::None\)/);
  assert.match(source, /set_microphone_capture_state\(webkit6::MediaCaptureState::None\)/);
  assert.match(source, /set_display_capture_state\(webkit6::MediaCaptureState::None\)/);
  assert.match(source, /connect_enter_fullscreen/);
  assert.match(source, /connect_leave_fullscreen/);
  assert.match(source, /"toggle_fullscreen"/);
  assert.match(source, /"discard_tab"/);
  assert.match(source, /"get_page_source"/);
  assert.match(source, /"load_html"/);
  assert.match(source, /"inspect"/);
  assert.match(source, /tab_stack_clone\.remove\(&tab\.webview\)/);
  assert.match(source, /PolicyDecisionType::NewWindowAction/);
  assert.match(source, /browser:new-tab-request/);
});

test("OsBrowserOmnibox source implements bangs, suggestions, and URL parsing", () => {
  const source = readSource("src/client/components/OsBrowserOmnibox.js");

  assert.match(source, /export class OsBrowserOmnibox/);
  assert.match(source, /!g\\s\+/);
  assert.match(source, /!w\\s\+/);
  assert.match(source, /!gh\\s\+/);
  assert.match(source, /parseUrlOrSearch/);
  assert.match(source, /updateSecurityBadge/);
  assert.match(source, /oba-suggestions/);
});

test("OsBrowserToolbar source defines navigation buttons and progress tracking", () => {
  const source = readSource("src/client/components/OsBrowserToolbar.js");

  assert.match(source, /export class OsBrowserToolbar/);
  assert.match(source, /oba-progress-bar/);
  assert.match(source, /oba-omnibox-slot/);
  assert.match(source, /btnBack/);
  assert.match(source, /btnForward/);
  assert.match(source, /btnReload/);
});

test("Mounted Clear Data panel provides time ranges, category selection and completion state", () => {
  const source = readSource("src/client/components/panels/ClearDataPanel.js");
  assert.match(source, /export class ClearDataPanel/);
  assert.match(source, /Delete browsing data/);
  assert.match(source, /Cookies and other site data/);
  assert.match(source, /Cached images and files/);
  assert.match(source, /host\.interact\("clear", \{ timeRange:/);
  assert.match(source, /Browsing data cleared/);
});

test("Actual Site Info panel renders security state and decided permissions", () => {
  const source = readSource("src/client/components/panels/SiteInfoPanel.js");
  assert.match(source, /export class SiteInfoPanel/);
  assert.match(source, /Connection is secure/);
  assert.match(source, /Connection is not secure/);
  assert.match(source, /PERMISSION_KINDS\.filter/);
});

test("native close detaches content from the GTK stack before dropping the window session", () => {
  const source = readSource("../../shell/src/browser.rs");
  const close = source.slice(source.indexOf("fn terminate_browser_tabs("), source.indexOf("/// Paints the view background a load of"));
  assert.match(close, /state\.tabs\.take\(\)/, "callbacks must run without a tabs borrow");
  assert.match(close, /stack\.remove\(&tab\.webview\)[\s\S]+terminate_tab\(tab, false\)[\s\S]+state\.session\.take\(\)/);
  assert.match(close, /session\.disconnect\(handler\)/);
  assert.match(source, /let popup_handler = content_wv\.connect_local\("create"/);
  assert.match(source, /tab\.webview\.disconnect\(tab\.popup_handler\)/);
  assert.match(source, /native_bridge::register\(chrome_cm, "browser", &[^\n]*, move \|raw_str\| \{\s*if state_clone\.is_closing\.get\(\) \{ return; \}/);
  assert.match(source, /GtkWindowExt::set_focus\(&win, None::<&gtk4::Widget>\)/);
});

test("the last native tab releases its session without waiting for GTK destruction", () => {
  const source = readSource("../../shell/src/browser.rs");
  assert.ok(!source.includes("_network_session: Some(session)"), "avoid an extra per-tab session owner");
  assert.ok(source.includes("let fullscreen_key_chrome = chrome_webview.downgrade()"));
  // The window's own reference and download listener go at once (below); the
  // process pool keeps the profile session warm until release_profile, and never drops one in use.
  assert.ok(source.includes("HashMap<std::path::PathBuf, webkit6::NetworkSession>"), "pool keeps the session");
  assert.ok(source.includes("(state.session.take(), state.download_handler.take())"), "window releases its reference");
  const release = source.slice(source.indexOf('"release_profile" =>'), source.indexOf('"hint_origin" =>'));
  assert.ok(release.includes("release_profile_session(&dir)"), "removal path releases the pooled session");
  assert.ok(source.includes("|session| session.ref_count() > 1"), "an in-use session is never released");
  for (const [event, next] of [["close_tab", "discard_tab"], ["discard_tab", "switch_tab"]]) {
    const start = source.indexOf('"' + event + '" =>');
    const end = source.indexOf('"' + next + '" =>', start);
    assert.ok(source.slice(start, end).includes("release_idle_session("), event);
  }
  for (const pending of ["permissions", "script_dialogs", "file_choosers", "auth_requests", "permission_queries"]) {
    assert.ok(source.includes("state.pending_" + pending + ".take()"), pending);
  }
});

test("the window's real state decides fullscreen, and WebKit owns a page's own fullscreen", () => {
  const source = readSource("../../shell/src/browser.rs");
  const module = readSource("../../shell/src/browser_fullscreen.rs");
  // Super+F or a window command must bring the toolbar back, so it follows the window itself.
  assert.match(module, /connect_fullscreened_notify\([\s\S]+?header\.set_visible\(!active\)/);
  assert.match(source, /BrowserFullscreen::install\(window, &header_row,/);
  // The page signals never drive the window: leaving a video must not end F11 fullscreen.
  const signals = source.slice(source.indexOf("content_wv.connect_enter_fullscreen("), source.indexOf("WebKit delegates link disposition"));
  assert.match(signals, /page_entered[\s\S]+connect_leave_fullscreen[\s\S]+page_left/);
  assert.doesNotMatch(signals, /unfullscreen\(|\.fullscreen\(\)|set_visible/);
  // While a page is fullscreen, Escape must pass the toolbar's shortcuts, which take every Escape.
  const keys = source.slice(source.indexOf('if key_name == "Escape" {'), source.indexOf("= chrome_shortcut_script(&key_name"));
  assert.match(keys, /EscapeAction::Page => return gtk4::glib::Propagation::Proceed,/);
  assert.match(keys, /EscapeAction::LeaveWindow => \{\s*fullscreen_key\.leave\(\);/);
  // Selecting the tab that is already shown must not end its fullscreen video.
  assert.match(source, /"switch_tab" => \{\s*if [^\n]+!= data\["tabId"\]\.as_str\(\) \{[^}]+fullscreen\.leave\(\);\s*\}/);
  // WebKitGTK does not restore the window when a fullscreen page crashes or its tab closes.
  assert.match(source, /connect_web_process_terminated\([^\n]+\n\s*crash_fullscreen\.page_gone\(/);
  assert.match(source, /"close_tab" => \{[\s\S]{0,400}fullscreen\.page_gone\(tab_id\)/);
  // The window frame must not draw a rim or round corners over a fullscreen page.
  assert.match(readSource("../../shell/src/bridge.rs"), /APP_WINDOW_CHROME_CLASS\}\.fullscreen \{\{ border-width: 0; border-radius: 0; box-shadow: none; \}\}/);
});
