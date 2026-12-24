import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const shellRoot = path.resolve(appRoot, "../../shell");
const readSharedSource = rel => fs.readFileSync(path.join(appRoot, "../system-ui-server", rel), "utf8");
const readDesktopSource = rel => fs.readFileSync(path.join(appRoot, "../desktop-shell", rel), "utf8");
const readSource = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");
const readShellSource = (rel) => fs.readFileSync(path.join(shellRoot, rel), "utf8");

test("OsBrowserSettingsStore owns settings storage/defaults/derivation as its own class", () => {
  const source = readSource("src/client/OsBrowserSettingsStore.js");

  assert.match(source, /static DEFAULTS = \{/);
  assert.match(source, /homepage: "about:newtab"/);
  assert.match(source, /searchEngine: "google"/);
  assert.match(source, /downloadsDir: ""/);
  assert.match(source, /restoreTabsOnStartup: true/);
  assert.match(source, /defaultZoom: 1/);
  assert.match(source, /static SEARCH_ENGINES = \{/);
  assert.match(source, /^\s*get\(\)/m);
  assert.match(source, /^\s*set\(patch\)/m);
  assert.match(source, /^\s*searchEngineUrl\(settings/m);
});

test("OsBrowserApp composes OsBrowserSettingsStore rather than owning settings state itself", () => {
  const source = readSource("src/client/components/OsBrowserApp.js");

  assert.match(source, /import \{ OsBrowserSettingsStore \} from "\.\.\/OsBrowserSettingsStore\.js"/);
  assert.match(source, /this\.settingsStore = new OsBrowserSettingsStore\(this\.profileStorage\)/);
  assert.doesNotMatch(source, /static DEFAULT_BROWSER_SETTINGS/);
  assert.doesNotMatch(source, /static SEARCH_ENGINES/);

  assert.match(source, /_getBrowserSettings\(\) \{\s*\n\s*return this\.settingsStore\.get\(\);/);
  assert.match(source, /_setBrowserSettings\(patch\)/);
  assert.match(source, /_applyBrowserSettings\(settings\)/);
  assert.match(source, /_openSettingsPanel\(\)/);
  assert.match(source, /_browseDownloadsDir\(\)/);
  assert.match(source, /mode: "open-folder"/);

  // Settings must actually be wired into real behavior, not just stored:
  assert.match(source, /this\.bus\.setDownloadsDir\(settings\.downloadsDir\)/);
  assert.match(source, /this\.omniboxComponent\.defaultSearchEngine = this\.settingsStore\.searchEngineUrl\(settings\)/);
  assert.match(source, /this\._getBrowserSettings\(\)\.restoreTabsOnStartup !== false && this\.restoreBrowserState\(\)/);
  assert.match(source, /return Number\(this\._getBrowserSettings\(\)\.defaultZoom\) \|\| 1;/);
  assert.match(source, /this\.bus\.navigate\(this\.activeTabId, this\._getBrowserSettings\(\)\.homepage\)/);
});

test("OsBrowserToolbar's Home button no longer hardcodes a URL directly", () => {
  const source = readSource("src/client/components/OsBrowserToolbar.js");
  assert.match(source, /this\.emit\("home-requested"\)/);
  assert.doesNotMatch(source, /this\.bus\?\.navigate\(this\.activeTabId, "https:\/\/duckduckgo\.com"\)/);
});

test("main browser menu is flat (Chrome-style) and excludes page-scoped items", () => {
  const source = readSource("src/client/components/OsBrowserApp.js");
  const menuBody = source.slice(source.indexOf("_updateMenu() {"), source.lastIndexOf("}"));

  // No more nested File/Edit/View category submenus burying everything two levels deep.
  assert.doesNotMatch(menuBody, /label: this\.t\("File"\)/);
  assert.doesNotMatch(menuBody, /label: this\.t\("Edit"\)/);
  assert.doesNotMatch(menuBody, /label: this\.t\("View"\)/);

  // Flat top-level actionable items, with separators grouping them.
  assert.match(menuBody, /id: "browser.tab.new", label: this\.t\("New Tab"\), shortcut: "Ctrl\+T"/);
  assert.match(menuBody, /\{ type: "separator" \}/);
  assert.match(menuBody, /label: this\.t\("Settings"\), action: \(\) => this\._openSettingsPanel\(\)/);

  // Page-scoped items must NOT be in the main menu: they live in the page
  // context menu or behind the lock icon instead.
  assert.doesNotMatch(menuBody, /Find in Page/);
  assert.doesNotMatch(menuBody, /View Page Source/);
  assert.doesNotMatch(menuBody, /Developer Tools/);
  assert.doesNotMatch(menuBody, /Zoom In/);
  assert.doesNotMatch(menuBody, /Full Screen/);
});

test("page context menu carries the page-scoped items moved out of the main menu", () => {
  const source = readSource("src/client/components/OsBrowserApp.js");
  const ctxBody = source.slice(source.indexOf("async _openPageContextMenu"), source.indexOf("const rectY ="));

  assert.match(ctxBody, /add\(`\$\{this\.t\("Zoom In"\)\}/);
  assert.match(ctxBody, /add\(this\.t\("Zoom Out"\)/);
  assert.match(ctxBody, /add\(this\.t\("Reset Zoom"\)/);
  assert.match(ctxBody, /add\(this\.t\("Site Settings…"\), \(\) => this\._openSiteInfoPanel\(\)\)/);
  assert.match(ctxBody, /add\("View Page Source", \(\) => this\.viewPageSource/);
});

test("OsBrowserOmnibox treats internal/local pages as a shared neutral state, not insecure", () => {
  const source = readSource("src/client/components/OsBrowserOmnibox.js");
  assert.match(source, /static isInternalUrl\(url\)/);
  assert.match(source, /const shown = OsBrowserOmnibox\.isInternalUrl\(url\) \? "" : url/);
  // updateSecurityBadge must use the SAME check setValue does, so a later
  // tab:tls event for the real underlying http://localhost:7070/... load
  // can't silently overwrite the neutral compass icon with a scary
  // "insecure" one.
  const badgeFn = source.slice(source.indexOf("updateSecurityBadge(url"), source.indexOf("updateSecurityBadge(url") + 400);
  assert.match(badgeFn, /OsBrowserOmnibox\.isInternalUrl\(url\)/);
});

test("hover-link status readout is wired end to end (native forward, bus, UI)", () => {
  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /forwardEvent\("tab:link-hover", "tab:link-hover"\)/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /this\.bus\.on\("tab:link-hover", \(\{ tabId, url \}\) => \{/);
  assert.match(appSource, /_updateLinkStatus\(url\)/);
  // Rendered by a real GTK label overlaying the whole window (browser.rs),
  // not a DOM element inside the ~104px chrome WebView -- confirmed live
  // 2026-08-26/27 that an in-page element there visually collided with the
  // bookmarks bar, the one other thing sharing that same strip.
  assert.match(appSource, /this\.bus\.setLinkStatus\(url\)/);
  assert.doesNotMatch(appSource, /oba-link-status/);
  // Must clear on tab switch so a stale hover from a previous tab doesn't linger.
  const selectTabBody = appSource.slice(appSource.indexOf("selectTab(tabId) {"), appSource.indexOf("selectTab(tabId) {") + 600);
  assert.match(selectTabBody, /this\._updateLinkStatus\(null\)/);

  const busSource2 = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource2, /setLinkStatus\(text\) \{/);

  const rustSource = readShellSource("src/browser.rs");
  assert.match(rustSource, /connect_mouse_target_changed/);
  assert.match(rustSource, /"tab:link-hover"/);
  assert.match(rustSource, /"tab:link-hover",\s*\n/); // present in COALESCED_EVENTS block
  assert.match(rustSource, /link_status_label: Label,/);
  assert.match(rustSource, /"set_link_status" =>/);
  assert.match(rustSource, /\| "set_link_status"/); // allowlisted
});

test("download destination collisions are guarded by an in-memory reservation, not just fs::exists", () => {
  const source = readShellSource("src/browser.rs");
  const downloads = readShellSource("src/browser_downloads.rs");
  assert.match(downloads, /static RESERVED: RefCell<HashSet<PathBuf>>/);
  // The folder is looked at on the disk thread, with a copy of the reserved names...
  assert.match(downloads, /path\.exists\(\) \|\| partial\(path\)\.exists\(\) \|\| reserved\.contains\(path\)/);
  // ...so the name is only ours once the set takes it; else another download was faster: look again.
  assert.match(downloads, /loop \{[\s\S]{0,700}if RESERVED\.with\(\|all\| all\.borrow_mut\(\)\.insert\(path\.clone\(\)\)\) \{/);
  assert.doesNotMatch(source, /static DOWNLOADS_DIR_OVERRIDE/);
  assert.match(source, /state_clone\.downloads_dir\.replace\(dir\)/);
  assert.match(source, /download\.web_view\(\)/);
  assert.match(source, /tab\.webview == source/);
  assert.match(source, /session\.disconnect\(handler\)/);
  assert.match(source, /"set_downloads_dir" =>/);
  assert.match(source, /\| "set_downloads_dir"/); // present in the known_action allowlist
});

test("a WebKit response converted into a download no longer renders the generic load-failure error page", () => {
  const source = readShellSource("src/browser.rs");
  assert.match(source, /error\.matches\(webkit6::PolicyError::FrameLoadInterruptedByPolicyChange\)/);
});

test("clear_browsing_data acks only after the native clear actually completes", () => {
  const source = readShellSource("src/browser.rs");
  const clearBody = source.slice(source.indexOf('"clear_browsing_data" =>'), source.indexOf('"evaluate_js" =>'));
  assert.match(clearBody, /deferred_ack = true;/);
  assert.match(clearBody, /"status": "cleared"/);
});

test("this app's own chrome theme toggle drives real-time prefers-color-scheme, independent of content background color", () => {
  const source = readShellSource("src/browser.rs");
  const setThemeBody = source.slice(source.indexOf('"set_theme" =>'), source.indexOf('"set_language" =>'));
  // AppMageOS has no separate desktop-portal color-scheme -- this toggle
  // IS the system theme, so prefers-color-scheme-aware sites must keep
  // following it live (confirmed live 2026-08-26: dropping this entirely
  // broke real-time light/dark switching for appmage.online/os.appmage.online).
  assert.match(setThemeBody, /set_gtk_application_prefer_dark_theme/);
  // Must NOT repaint every open tab's content background dark on a chrome
  // theme switch -- confirmed live 2026-08-26 (screenshot: workspace.
  // google.com rendering with a black background behind its own
  // light-themed page) that this broke any page not opaquely painting its
  // whole viewport. This fix is independent of the prefers-color-scheme
  // propagation above -- both now coexist correctly.
  assert.doesNotMatch(setThemeBody, /tab\.webview\.set_background_color/);
});

test("every content WebView is explicitly built against one shared WebContext, matching Epiphany's own working pattern", () => {
  const source = readShellSource("src/browser.rs");

  assert.match(source, /web_context: webkit6::WebContext,/);
  // The Browser process's own context (with its memory limits), else the default.
  assert.match(source, /let web_context = browser_web_context\(\);/);
  assert.match(source, /OWN_WEB_CONTEXT\.with\(\|slot\| slot\.borrow\(\)\.clone\(\)\)\s*\n\s*\.or_else\(webkit6::WebContext::default\)/);
  assert.match(source, /web_context\.set_preferred_languages\(&\[&lang_init, "en-US", "en"\]\);/);
  assert.match(source, /web_context,\s*\n\s*settings,/); // passed into BrowserState's constructor

  const wvBuilderSection = source.slice(source.indexOf("let mut wv_builder = WebView::builder()"), source.indexOf("let mut wv_builder = WebView::builder()") + 200);
  assert.match(wvBuilderSection, /\.web_context\(&state_clone\.web_context\)/);

  // The "set_language" handler must mutate that SAME stored instance, not
  // re-fetch WebContext::default() (never confirmed to be the same object
  // our views are actually built against).
  const setLanguageBody = source.slice(source.indexOf('"set_language" =>'), source.indexOf('"set_language" =>') + 1200);
  assert.match(setLanguageBody, /state_clone\.web_context\.set_preferred_languages\(&\[lang, "en-US", "en"\]\)/);
  assert.doesNotMatch(setLanguageBody, /webkit6::WebContext::default\(\)/);

  // The old unverified raw-FFI fallback must be gone, not left as dead code.
  assert.doesNotMatch(source, /unsafe extern "C" \{\s*\n\s*fn webkit_web_context_set_preferred_languages/);
});

test("web pages always get a light native background, never tied to this app's own dark/light chrome preference", () => {
  // 2026-12-16: only the Browser's own pages (New Tab, error pages) take the theme surface, so a
  // new tab no longer flashes white; any web page keeps the white canvas (browser_background.rs).
  const source = readShellSource("src/browser.rs");
  const newTabSection = source.slice(source.indexOf('fn create_content_tab('), source.indexOf('fn create_content_tab(') + 30000);
  assert.match(newTabSection, /paint_page_background\(state_clone, &content_wv, &raw_url, false\)/);
  const background = readShellSource("src/browser_background.rs");
  assert.match(background, /pub const WEB_PAGE: Rgb = Rgb\(0\.98, 0\.98, 0\.99\);/);
  const decide = background.slice(background.indexOf("pub fn background_for"), background.indexOf("pub fn theme_surface"));
  assert.match(decide, /if error_page \|\| is_browser_page\(uri\) \{ theme \} else \{ WEB_PAGE \}/);
  assert.doesNotMatch(decide, /is_dark/, "a web page's canvas does not follow the theme");
});

test("OsBrowserTransientPanel composes one renderer class per panel kind instead of rendering all of them itself", () => {
  const source = readSource("src/client/components/OsBrowserTransientPanel.js");

  for (const cls of [
    "OmniboxPanel", "FindPanel", "DownloadsPanel", "SiteInfoPanel", "ClearDataPanel",
    "SiteSettingsPanel", "PermissionPanel", "ScriptDialogPanel", "AuthPanel", "SettingsPanel"
  ]) {
    assert.match(source, new RegExp(`import \\{ ${cls} \\} from "\\./panels/${cls}\\.js"`));
  }

  assert.match(source, /this\._panels = \{/);
  assert.match(source, /this\._panels\[props\.kind\]\?\.render\(props\)/);
  assert.match(source, /this\._panels\[kind\]\?\.resetTransientState\?\.\(request\.props, request\.generation\)/);

  // The old inline render bodies must actually be gone, not just unused --
  // otherwise this is dead code sitting alongside the real implementation.
  assert.doesNotMatch(source, /_renderClearData\(/);
  assert.doesNotMatch(source, /_renderSiteSettings\(/);
  assert.doesNotMatch(source, /_renderSettings\(/);
  assert.doesNotMatch(source, /_renderPermission\(/);
});

test("each panel kind is its own small class under browser/panels/", () => {
  const cases = [
    ["OmniboxPanel", /class OmniboxPanel/],
    ["FindPanel", /class FindPanel/],
    ["DownloadsPanel", /class DownloadsPanel/],
    ["SiteInfoPanel", /class SiteInfoPanel/],
    ["ClearDataPanel", /class ClearDataPanel/],
    ["SiteSettingsPanel", /class SiteSettingsPanel/],
    ["PermissionPanel", /class PermissionPanel/],
    ["ScriptDialogPanel", /class ScriptDialogPanel/],
    ["AuthPanel", /class AuthPanel/],
    ["SettingsPanel", /class SettingsPanel/]
  ];
  for (const [file, pattern] of cases) {
    const source = readSource(`src/client/components/panels/${file}.js`);
    assert.match(source, pattern);
    assert.match(source, /render\(props/);
  }

  // Permission-kind list/labels are shared, not duplicated per class.
  const kindsSource = readSource("src/client/components/panels/PermissionKinds.js");
  assert.match(kindsSource, /export const PERMISSION_KINDS/);
  assert.match(kindsSource, /export function permissionLabel/);
  assert.match(readSource("src/client/components/panels/SiteInfoPanel.js"), /import \{ PERMISSION_KINDS \} from "\.\/PermissionKinds\.js"/);
  assert.match(readSource("src/client/components/panels/SiteSettingsPanel.js"), /import \{ PERMISSION_KINDS \} from "\.\/PermissionKinds\.js"/);
  assert.match(readSource("src/client/components/panels/PermissionPanel.js"), /import \{ permissionLabel \} from "\.\/PermissionKinds\.js"/);
});

test("OsBrowserNavGroup is its own class emitting events instead of calling the bus directly", () => {
  const navSource = readSource("src/client/components/OsBrowserNavGroup.js");
  assert.match(navSource, /export class OsBrowserNavGroup/);
  assert.match(navSource, /this\.emit\("back-requested"\)/);
  assert.match(navSource, /this\.emit\("forward-requested"\)/);
  assert.match(navSource, /this\.emit\(this\.isLoading \? "stop-requested" : "reload-requested"\)/);
  assert.match(navSource, /this\.emit\("home-requested"\)/);
  assert.doesNotMatch(navSource, /this\.bus\??\./);

  const toolbarSource = readSource("src/client/components/OsBrowserToolbar.js");
  assert.match(toolbarSource, /import \{ OsBrowserNavGroup \} from "\.\/OsBrowserNavGroup\.js"/);
  assert.match(toolbarSource, /this\.navGroupComponent = await this\.initializeChild\(new OsBrowserNavGroup/);
  for (const event of ["back-requested", "forward-requested", "reload-requested"]) assert.ok(toolbarSource.includes(`this.navGroupComponent.on("${event}", () => this.emit("${event}"))`));
  assert.match(toolbarSource, /this\.navGroupComponent\.on\("stop-requested", \(\) => this\.bus\?\.stop/);
});

test("new trace logging uses the shared Logger (this.log), not raw console.log", () => {
  const overlaySource = readDesktopSource("src/client/components/overlays/OsSystemOverlay.js");
  const traceLines = overlaySource.split("\n").filter(l => l.includes("[trace]"));
  assert.ok(traceLines.length >= 4, "expected multiple [trace] log lines in OsSystemOverlay");
  for (const line of traceLines) {
    // Debug level: with warn, every menu opened or closed put stack traces into the session log (2026-12-17).
    assert.match(line, /this\.log\.debug\(/, `trace line should use this.log.debug: ${line}`);
  }

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  const appTraceLines = appSource.split("\n").filter(l => l.includes("[trace]"));
  assert.ok(appTraceLines.length >= 3, "expected multiple [trace] log lines in OsBrowserApp");
  const toolbarTraceLines = readSource("src/client/components/OsBrowserToolbar.js").split("\n").filter(l => l.includes("[trace]"));
  for (const line of [...appTraceLines, ...toolbarTraceLines]) {
    assert.match(line, /this\.log\.debug\(/, `trace line should use this.log.debug: ${line}`);
  }
});

test("popups (window.open()) get a real native WebView via the create signal, sharing opener lineage like Epiphany's related_view", () => {
  const source = readShellSource("src/browser.rs");

  assert.match(source, /fn create_content_tab\(/);
  assert.match(source, /related_view: Option<&WebView>,\s*\n\) -> WebView \{/);
  assert.match(source, /if let Some\(rv\) = related_view \{\s*\n\s*wv_builder = wv_builder\.related_view\(rv\);/);
  assert.match(source, /content_wv\.connect_local\("create", false, move \|values\| \{/);
  assert.match(source, /Some\(opener_wv\),/);
  assert.match(source, /"browser:popup-opened"/);
  assert.match(source, /new_wv\.upcast::<gtk4::Widget>\(\)/);

  // The "new_tab" match arm must now just extract fields and delegate,
  // not duplicate the ~1000 lines of per-tab wiring inline.
  const newTabArm = source.slice(source.indexOf('"new_tab" => {'), source.indexOf('"new_tab" => {') + 900);
  assert.match(newTabArm, /create_content_tab\(/);
  assert.match(newTabArm, /None,\s*\n\s*\);\s*\n\s*\}/);
});

test("popup-opened events register UI bookkeeping only, never a second native tab", () => {
  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /forwardEvent\("browser:popup-opened", "browser:popup-opened"\)/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /this\.bus\.on\("browser:popup-opened", \(\{ tabId, url, disposition \}\) => \{/);
  assert.match(appSource, /skipNativeCreate: true/);

  const newTabBody = appSource.slice(appSource.indexOf("newTab(options = {}) {"), appSource.indexOf("newTab(options = {}) {") + 3200);
  // A restored background tab starts discarded and also gets no native view (B-TAB-4).
  assert.match(newTabBody, /if \(!options\.skipNativeCreate && !spareId && !tab\.discarded\) \{\s*\n\s*this\.bus\.send\("new_tab"/);
});

test("one shared WebKitSettings object for every tab, matching Epiphany's ephy_embed_prefs_get_settings()", () => {
  const source = readShellSource("src/browser.rs");

  assert.match(source, /settings: webkit6::Settings,/);
  assert.match(source, /let settings = webkit6::Settings::new\(\);/);
  assert.match(source, /view_profile::apply_settings\(&settings, crate::view_profile::Profile::Tab\);/);
  assert.match(readShellSource("src/view_profile.rs"), /set_hardware_acceleration_policy\(webkit6::HardwareAccelerationPolicy::Always\);/);
  assert.match(source, /\.settings\(&state_clone\.settings\)/);

  // The old per-tab mutation block must actually be gone.
  assert.doesNotMatch(source, /webkit6::prelude::WebViewExt::settings\(&content_wv\)/);
});

test("Intelligent Tracking Prevention is enabled by default and Settings-page-configurable, matching Epiphany", () => {
  const source = readShellSource("src/browser.rs");

  assert.match(source, /itp_enabled: Cell<bool>,/);
  assert.match(source, /itp_enabled: Cell::new\(true\),/);
  assert.match(source, /session\.set_itp_enabled\(state\.itp_enabled\.get\(\)\);/);
  assert.match(source, /let session = if state\.profile\.private[\s\S]*NetworkSession::new_ephemeral\(\)[\s\S]*session\.set_itp_enabled/);
  assert.match(source, /PROFILE_SESSIONS\.with/);
  assert.match(source, /"set_tracking_prevention" =>/);
  assert.match(source, /\| "set_tracking_prevention"/); // allowlisted

  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /setTrackingPrevention\(enabled\)/);

  const storeSource = readSource("src/client/OsBrowserSettingsStore.js");
  assert.match(storeSource, /trackingPreventionEnabled: true/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /this\.bus\.setTrackingPrevention\(settings\.trackingPreventionEnabled !== false\)/);

  const panelSource = readSource("src/client/components/panels/SettingsPanel.js");
  assert.match(panelSource, /trackingPreventionEnabled: trackingInput\.checked/);
});

test("favicon is re-checked on every load-finished, not just the property's own change-notify, matching Epiphany", () => {
  const source = readShellSource("src/browser.rs");

  assert.match(source, /let emit_favicon: Rc<dyn Fn\(&WebView\)> = Rc::new\(move \|wv: &WebView\| \{/);
  // Registered from the "favicon" property notify (still needed for a
  // still-open tab that stays on the same page while the icon changes)...
  assert.match(source, /content_wv\.connect_notify_local\(Some\("favicon"\), move \|wv, _\| emit_favicon\(wv\)\)/);
  // ...AND re-checked explicitly on every LoadEvent::Finished, since a
  // GObject property only notifies on an actual value *change* and a
  // cached favicon can already be sitting there with nothing to notify.
  const loadChangedBody = source.slice(source.indexOf("content_wv.connect_load_changed(move |wv, event| {"), source.indexOf("content_wv.connect_load_changed(move |wv, event| {") + 1800);
  assert.match(loadChangedBody, /emit_favicon_on_finish\(wv\);/);
});

test("OsBrowserHistoryStore records real visits and backs a History page, omnibox suggestions, and Clear Browsing Data", () => {
  const storeSource = readSource("src/client/OsBrowserHistoryStore.js");
  assert.match(storeSource, /export class OsBrowserHistoryStore/);
  assert.match(storeSource, /addVisit\(url, title, favicon\)/);
  assert.match(storeSource, /search\(query, limit = 6\)/);
  assert.match(storeSource, /clear\(\)/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /import \{ OsBrowserHistoryStore \} from "\.\.\/OsBrowserHistoryStore\.js"/);
  assert.match(appSource, /this\.historyStore = new OsBrowserHistoryStore\(this\.profileStorage\)/);
  // Never recorded for incognito tabs or internal/about: pages.
  const tabUrlBody = appSource.slice(appSource.indexOf('this.bus.on("tab:url"'), appSource.indexOf('this.bus.on("tab:tls"'));
  assert.match(tabUrlBody, /if \(!this\.isIncognito && tab\.loadError !== url\) tab\.lastVisit = \{ url, undo: this\.historyStore\.addVisit\(url, tab\.title, tab\.favicon\) \};/);
  assert.match(tabUrlBody, /\} else \{[\s\S]*if \(!this\.isIncognito && tab\.loadError !== url\) tab\.lastVisit = \{ url, undo: this\.historyStore\.addVisit/);

  // Clear Browsing Data's history checkbox actually clears it now (was a
  // disabled, permanently no-op checkbox before this store existed).
  const clearDataPanelSource = readSource("src/client/components/panels/ClearDataPanel.js");
  assert.doesNotMatch(clearDataPanelSource, /Not yet available/);
  assert.match(clearDataPanelSource, /\{ type: "history", label: host\.t\("Browsing history"\), checked: true \}/);
  assert.match(appSource, /this\.historyStore\.clear\(\);/);

  // History menu item + shortcut, and a real History page/panel.
  assert.match(appSource, /_openHistoryPanel\(\)/);
  assert.match(appSource, /label: this\.t\("Show Full History"\), shortcut: "Ctrl\+H"/);
  assert.match(appSource, /ctrl && key === "h"/);
  const panelSource = readSource("src/client/components/panels/HistoryPanel.js");
  assert.match(panelSource, /export class HistoryPanel/);
  const transientSource = readSource("src/client/components/OsBrowserTransientPanel.js");
  assert.match(transientSource, /import \{ HistoryPanel \} from "\.\/panels\/HistoryPanel\.js"/);
  assert.match(transientSource, /history: new HistoryPanel\(this\)/);

  // Omnibox suggests from real history too, not just bookmarks.
  const omniboxSource = readSource("src/client/components/OsBrowserOmnibox.js");
  assert.match(omniboxSource, /this\.historyStore = config\.historyStore \|\| null;/);
  assert.match(omniboxSource, /this\.historyStore\.search\(trimmed, 6\)/);
});

test("View Page Source now applies real syntax highlighting, not a plain escaped dump", () => {
  const source = readSource("src/client/components/OsBrowserApp.js");
  assert.match(source, /_highlightHtmlSource\(escaped\)/);
  assert.match(source, /this\._highlightHtmlSource\(escapeHtml\(response\.source\)\)/);
});

test("Find in page reports a real match count, not a static 0/0", () => {
  const rustSource = readShellSource("src/browser.rs");
  assert.match(rustSource, /finder\.count_matches\(text, options\.bits\(\), 100\)/);
  assert.match(rustSource, /connect_found_text/);
  assert.match(rustSource, /connect_failed_to_find_text/);
  assert.match(rustSource, /connect_counted_matches/);
  assert.match(rustSource, /"tab:find-result"/);
  assert.match(rustSource, /"tab:find-match-count"/);

  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /forwardEvent\("tab:find-result", "tab:find-result"\)/);
  assert.match(busSource, /forwardEvent\("tab:find-match-count", "tab:find-match-count"\)/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /this\.bus\.on\("tab:find-result"/);
  assert.match(appSource, /this\.bus\.on\("tab:find-match-count"/);
  // The query must be re-sent alongside every count update, not just the
  // count itself -- FindPanel's render() sets input.value from props.query
  // on every re-render, so omitting it would revert the user's typed text.
  const openFindBody = appSource.slice(appSource.indexOf("_openFindPanel() {"), appSource.indexOf("_openDownloadsPanel() {"));
  assert.match(openFindBody, /handle\?\.update\(\{ props: \{ query, count: /);

  // Reused panel instance must not steal focus/select-all on every
  // count-only update, only on a genuine new open.
  const findPanelSource = readSource("src/client/components/panels/FindPanel.js");
  assert.match(findPanelSource, /resetTransientState\(_props, generation\)/);
  assert.match(findPanelSource, /if \(!this\._openedOnce\)/);
});

test("Print wires a real native print dialog (WebKitPrintOperation), reachable from the page context menu and Ctrl+P", () => {
  const rustSource = readShellSource("src/browser.rs");
  assert.match(rustSource, /"print" =>/);
  assert.match(rustSource, /\| "print"/); // allowlisted
  assert.match(rustSource, /webkit6::PrintOperation::new\(&webview\)/);
  assert.match(rustSource, /print_op\.run_dialog\(Some\(&browser_window_clone\)\)/);
  // The tab lookup must not hold state_clone.tabs's RefCell borrow across
  // run_dialog(), which spins a nested GTK main loop -- any other handler
  // touching tabs during that (favicon/title updates, etc.) would panic
  // with a BorrowError, which is what crashed the shell on print
  // (confirmed live 2026-08-26).
  const printBody = rustSource.slice(rustSource.indexOf('"print" =>'), rustSource.indexOf('"toggle_fullscreen" =>'));
  assert.doesNotMatch(printBody, /tabs\.borrow\(\)\.get\(tab_id\)\s*\{/);

  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /print\(tabId\) \{\s*\n\s*this\.send\("print", \{ tabId \}\);/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /add\(this\.t\("Print…"\), \(\) => this\.bus\.print\(detail\.tabId\)/);
  assert.match(appSource, /ctrl && key === "p"/);
  // Page-scoped -- must not be in the main menu (same rule as Find/Zoom/View Source).
  const menuBody = appSource.slice(appSource.indexOf("_updateMenu() {"), appSource.lastIndexOf("}"));
  assert.doesNotMatch(menuBody, /Print/);
});

test("Bookmarks Manager exists with folders, inline edit, and search -- not just the bar + flat menu list", () => {
  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /_openBookmarksManagerPanel\(\)/);
  assert.match(appSource, /label: this\.t\("Bookmark Manager"\), shortcut: "Ctrl\+Shift\+O"/);
  assert.match(appSource, /ctrl && e\.shiftKey && key === "o"/);
  // Stable ids + folder field, assigned lazily for pre-existing data.
  assert.match(appSource, /if \(!bm\.id\) \{ bm\.id = /);
  assert.match(appSource, /if \(bm\.folder === undefined\) \{ bm\.folder = ""; /);

  const panelSource = readSource("src/client/components/panels/BookmarksManagerPanel.js");
  assert.match(panelSource, /export class BookmarksManagerPanel/);
  assert.match(panelSource, /folderInput\.setAttribute\("list", folderListId\)/);
  assert.match(panelSource, /host\.interact\("update", \{ id: bm\.id, title: titleInput\.value \}\)/);
  assert.match(panelSource, /host\.interact\("remove", \{ id: bm\.id \}\)/);

  const transientSource = readSource("src/client/components/OsBrowserTransientPanel.js");
  assert.match(transientSource, /"bookmarks-manager": new BookmarksManagerPanel\(this\)/);
});

test("only the Browser backend reads the keyring, with no password in a transient action", () => {
  const storeSource = readSource("src/client/OsBrowserPasswordManager.js");
  assert.doesNotMatch(storeSource, /KeyringRpc|localStorage/);
  assert.match(storeSource, /NEVER_SAVE_KEY = "appmage.browser.passwordsNeverSave"/);
  const backend = readSource("src/server/BrowserLoginStore.js");
  assert.match(backend, /this.keyring.getDatabases/);
  assert.match(backend, /this.keyring.getSecrets/);
  assert.match(backend, /this.keyring.saveSecret/);
  assert.match(backend, /this.keyring.deleteSecret/);
  assert.match(backend, /attributes\?\.kind === "browser-password"/);
  assert.match(backend, /kind: "browser-password"/);
  assert.match(readSource("src/server/rpc/OsBrowserRpc.js"), /getService\("KeyringService"\)/);

  const rustSource = readShellSource("src/browser.rs");
  // In the Browser's private script world, out of web pages' reach.
  assert.match(rustSource, /register_script_message_handler\("password_manager", Some\(PAGE_WORLD\)\)/);
  assert.match(rustSource, /window\.__appmageFillCredentials = \(username, password, origin, choice\)/);
  assert.match(rustSource, /"request_autofill" => "tab:autofill-requested"/);
  assert.match(rustSource, /"submit" => "tab:password-submitted"/);

  const busSource = readSource("src/client/OsBrowserBus.js");
  assert.match(busSource, /forwardEvent\("tab:autofill-requested", "tab:autofill-requested"\)/);
  assert.match(busSource, /forwardEvent\("tab:password-submitted", "tab:password-submitted"\)/);

  const appSource = readSource("src/client/components/OsBrowserApp.js");
  assert.match(appSource, /this\.passwordManager = new OsBrowserPasswordManager\(this\.rpc\.bind\(this\), this\.profileStorage\)/);
  assert.match(appSource, /this\.logins\.offer\(form\)/);
  assert.match(appSource, /this\.logins\.submitted\(form\)/);
  const loginUI = readSource("src/client/BrowserLoginUI.js");
  assert.doesNotMatch(loginUI, /oba-login-notice/);
  assert.doesNotMatch(loginUI, /triggerTransientAction/);
  const decision = readSource("src/client/components/panels/LoginDecisionPanel.js");
  assert.match(decision, /event.isTrusted/);
  assert.doesNotMatch(decision, /props.password|\.finish\(/);
  assert.doesNotMatch(readSource("src/client/components/OsBrowserTransientPanel.js"), /save-password/);
});

test("openMenu() only treats an entry as a group (pushing a header) when it actually carries children, not every flat actionable item", () => {
  // openMenu() (the REAL renderer for every app's hamburger menu -- .oas-menu
  // / renderMenu() is dead code, never invoked by the real toggleMenu() flow)
  // iterates this.menuModel treating every top-level entry as a "group": a
  // truthy .label/.labelKey pushed a section header unconditionally, so a
  // flat item with its own display label (no .items/.children) rendered
  // TWICE -- once as a spurious header, once as its single-item fallback
  // group. Confirmed live 2026-08-26 via screenshot (every top-level browser
  // menu item duplicated as header+row). Fixed by only treating an entry as
  // a real group when it has .items/.children.
  const source = readSharedSource("src/client/components/app-shell/OsAppShellBase.js");
  const openMenuBody = source.slice(source.indexOf("async openMenu() {"), source.indexOf("closeMenu() {"));
  // A group with .children (not .items) is a genuine nested submenu -- one
  // real flyout item, not flattened inline. Confirmed live 2026-08-26/27
  // that a flat header + rows still read as "no real submenus" even after
  // the duplicate-header bug was fixed.
  assert.match(openMenuBody, /if \(group\.children\) \{/);
  assert.match(openMenuBody, /type: "submenu",/);
  assert.match(openMenuBody, /children: mapItems\(group\.children\)/);
  assert.match(openMenuBody, /const isRealGroup = Boolean\(group\.items\);/);
  assert.match(openMenuBody, /if \(isRealGroup && \(group\.label \|\| group\.labelKey\)\)/);

  // OsContextMenu.js must actually render a real flyout for a
  // `type: "submenu"` item (open a nested panel positioned beside it), not
  // just render it as an inert button.
  const ctxSource = readDesktopSource("src/client/components/overlays/OsContextMenu.js");
  assert.match(ctxSource, /renderSubmenuPanel\(children, anchorRow, config\)/);
  assert.match(ctxSource, /item\.type === "submenu"/);

  // OsBrowserApp.js's menu model must wrap standalone actionable items in
  // an { items: [...] } group with no top-level .label, so no header gets
  // pushed for them; History/Bookmarks keep their real .label + .children.
  const browserSource = readSource("src/client/components/OsBrowserApp.js");
  const updateMenuBody = browserSource.slice(browserSource.indexOf("_updateMenu() {"), browserSource.lastIndexOf("}"));
  assert.match(updateMenuBody, /\{ items: \[/);
  assert.match(updateMenuBody, /label: this\.t\("History"\),\s*\n\s*children: \[/);
  assert.match(updateMenuBody, /label: this\.t\("Bookmarks"\),\s*\n\s*children: \[/);
});
