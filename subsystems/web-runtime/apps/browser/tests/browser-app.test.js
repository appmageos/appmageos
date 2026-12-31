import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const readSharedSource = rel => fs.readFileSync(path.join(appRoot, "../system-ui-server", rel), "utf8");
const readSource = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("OsBrowserApp source wires modular atomic components via OsBrowserBus", () => {
  const source = readSource("src/client/components/OsBrowserApp.js");

  assert.match(source, /import \{ OsBrowserBus \} from "\.\.\/OsBrowserBus\.js"/);
  for (const name of ["OsBrowserToolbar", "OsBrowserOmnibox", "OsBrowserBookmarksBar", "OsBrowserDownloadsDrawer"])
    assert.ok(source.includes(`import { ${name} } from "./${name}.js"`));

  assert.match(source, /new OsBrowserBus\(\)/);
  assert.match(source, /this\.toolbarComponent/);
  assert.match(source, /this\.omniboxComponent/);
  assert.match(source, /this\.bookmarksBarComponent/);
  assert.match(source, /component: "browser_panel"/);
  assert.match(source, /anchorEl: this\.toolbarComponent\.btnFind/);
  assert.match(source, /anchorEl: this\.toolbarComponent\.btnDownloads/);
  assert.match(source, /placement: "bottom-start"/);
  assert.match(source, /browserPanelIntent/);
  assert.match(source, /superseded-before-visible/);
  assert.match(source, /requestAnimationFrame\(\(\) => \{ if \(this\.activeTabId === tabId\) this\.omniboxComponent\?\.focusForTyping/);
  assert.match(source, /ctrl && e\.shiftKey && key === "r"/);
  assert.match(source, /this\.bus\.reload\(this\.activeTabId, true\)/);
  assert.match(source, /async clearBrowsingData\(payload = \{\}\)/);
  assert.match(source, /removeItem\("appmage\.browser\.recentlyClosed"\)/);
  assert.match(source, /this\.sessions\.clear\(\)/);
  assert.match(source, /appmage\.browser\.preferences/);
  assert.match(source, /appmage\.browser\.bookmarks/);
  assert.match(source, /oba-private-badge/);
  assert.match(source, /viewPageSource/);
  assert.match(source, /this\.bus\.inspect\(this\.activeTabId\)/);
  assert.match(source, /_wireMemoryPressure/);
  assert.match(source, /const client = this\.appClient \|\| \(typeof window !== "undefined" \? window\.appClient : null\);\n    return client\?\.rpcClient\?\.socket \|\| client\?\.socket/);
  assert.match(source, /this\._listenBrowser\(this\._browserControllerSocket\(\), "memory-pressure:discard"/);
  assert.match(source, /this\.bus\.discardTab\(victim\.id, reason\)/);
  assert.match(source, /this\.bus\.newTab\(tab\.id, tab\.url/);
  assert.match(source, /if \(tab\?\.discarded\) return;/);
  assert.match(source, /return Boolean\(!tab \|\| tab\.id === this\.activeTabId/);
  // "Keep Active" tab-freeze-protection is distinct from Pin: it must make
  // _isTabProtected() return true (full discard immunity), be part of the
  // published browser-controller snapshot, and persist through the same
  // localStorage session path pinned state already uses.
  assert.match(source, /tab\.downloading \|\| tab\.keepActive\)/);
  assert.match(source, /keepActive: Boolean\(tab\.keepActive\)/);
  assert.match(source, /keepActive: t\.keepActive/);
  assert.match(source, /tab-keep-active-toggle/);
});

test("OsAppShellBase source generically implements tab favicons, media indicators, pinning, and context menu", () => {
  const source = readSharedSource("src/client/components/app-shell/OsAppShellBase.js");

  assert.match(source, /oas-tab-favicon/);
  assert.match(source, /oas-tab-media-btn/);
  assert.match(source, /data-pinned="true"/);
  assert.match(source, /showTabContextMenu/);
  assert.match(source, /tab-pinned-toggle/);
  assert.match(source, /tab-mute-toggle/);
  assert.match(source, /component: "app_shell_menu"/);
  assert.match(source, /setTabPinned/);
  assert.match(source, /scrollbar-width: none/);
  assert.match(source, /dataset\.keepActive = "true"/);
  assert.match(source, /setTabKeepActive/);
  assert.match(source, /oas-tab-keep-active-marker/);
});

test("the shared app shell exclusively owns standard browser tab shortcuts", () => {
  const browserSource = readSource("src/client/components/OsBrowserApp.js");
  const shellSource = readSharedSource("src/client/components/app-shell/OsAppShellBase.js");
  const shortcutHandler = browserSource.slice(
    browserSource.indexOf("_registerChromeShortcuts()"),
    browserSource.indexOf("/* ── OS Menu Integration ── */")
  );

  assert.match(browserSource, /tabsShortcutsEnabled:\s*true/);
  assert.match(shellSource, /registerHotkey\("shell-new-tab"/);
  assert.match(shellSource, /registerHotkey\("shell-close-tab"/);
  assert.match(shellSource, /registerHotkey\("shell-next-tab"/);
  assert.match(shellSource, /registerHotkey\("shell-prev-tab"/);
  assert.doesNotMatch(shortcutHandler, /ctrl && key === "t"/);
  assert.doesNotMatch(shortcutHandler, /ctrl && \(key === "w"/);
  assert.doesNotMatch(shortcutHandler, /key === "pagedown"/);
  assert.doesNotMatch(shortcutHandler, /key === "pageup"/);
});

test("Owning manifest supplies Browser launch identity, MIME types and reuse policy", () => {
  const app = JSON.parse(readSource("app.json"));
  assert.equal(app.id, "org.appmage.Browser"); assert.equal(app.launch.component.export, "OsBrowserApp");
  assert.equal(app.icon, "appmage-browser"); assert.equal(app.launch.policy, "shared"); assert.equal(app.launch.contextKey, "url");
  for (const type of ["x-scheme-handler/http", "x-scheme-handler/https", "text/html"]) assert.ok(app.mimeTypes.includes(type));
});

test("OsBrowserRpc defines comprehensive browser automation endpoints", () => {
  const source = readSource("src/server/rpc/OsBrowserRpc.js");

  assert.match(source, /openTab/);
  assert.match(source, /listTabs/);
  assert.match(source, /navigate/);
  assert.match(source, /registry\.launchApp\("org\.appmage\.Browser",/);
  assert.doesNotMatch(source, /registry\.launchApp\(\{\s*id:/);
});

test("DesktopAppRegistryRpc preserves browser URLs through the launch boundary", () => {
  const source = readSharedSource("src/server/rpc/DesktopAppRegistryRpc.js");

  assert.match(source, /url:\s*z\.string\(\)\.url\(\)\.optional\(\)/);
  // The registry call gained more fields (threadId for the Assistant); what matters is
  // that url and incognito still reach service.launchApp alongside the caller's context.
  assert.match(source, /service\.launchApp\(targetId, \{[^\n]*\burl, incognito\b[^\n]*\bcontext \}\)/);
});
