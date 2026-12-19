import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { placeEdgeMenu } from "../src/client/core/ShellGeometry.js";
import { removeAppletFromPanelSettings } from "../../desktop-shell/src/client/components/panel/panel-content-state.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");

test("panel context menus use overlay-local edges without a duplicate panel offset", () => {
  assert.deepEqual(placeEdgeMenu({ x: 120, y: 20, width: 220, height: 180, viewportWidth: 1280, viewportHeight: 720, edge: "top", thickness: 48, gap: 10 }), { x: 120, y: 10 });
  assert.deepEqual(placeEdgeMenu({ x: 120, y: 700, width: 220, height: 180, viewportWidth: 1280, viewportHeight: 720, edge: "bottom", thickness: 48, gap: 10 }), { x: 120, y: 530 });
});

test("greeter owns theme switching and exposes only implemented footer actions", () => {
  const layout = read("../desktop-shell/src/client/login-layout.js");
  const login = read("../desktop-shell/src/client/components/login/OsLoginShell.js");
  assert.doesNotMatch(layout, /OSThemeSelector/);
  assert.doesNotMatch(login, /title="Accessibility"/);
  assert.match(login, /id="network-btn"/);
  assert.match(login, /SystemRpc\.scanWifiNetworks/);
  assert.match(login, /data\?\.name === "greeter"/);
});

test("cold panel startup constructs independent applets concurrently", () => {
  const panel = read("../desktop-shell/src/client/components/panel/OsDesktopPanel.js");
  assert.match(panel, /Promise\.all\(appletIds\.map\(getOrSetupApplet\)\)/);
});

test("uninstalling a marketplace applet removes every persisted panel placement", () => {
  const settings = {
    layout: { left: ["taskrunner", "launcher"], center: [], right: ["recordingindicator"] },
    panels: [{ id: "top", layout: { left: ["launcher"], center: [], right: ["recordingindicator", "clock"] } }],
    workspaceProfiles: {
      "0,0": { panels: { top: { layout: { left: [], center: ["recordingindicator"], right: [] } } } },
      "1,0": { panels: { top: { layout: { left: [], center: [], right: ["recordingindicator"] } } } }
    }
  };
  const next = removeAppletFromPanelSettings(settings, "recordingindicator");
  assert.doesNotMatch(JSON.stringify(next), /recordingindicator/);
  assert.match(JSON.stringify(next), /taskrunner/);
  assert.match(JSON.stringify(next), /clock/);
  assert.match(JSON.stringify(settings), /recordingindicator/);
});

test("panel applet context menus use panel-local client coordinates", () => {
  for (const file of ["WorkspacesApplet.js", "WindowControlsApplet.js", "TrayApplet.js"]) {
    const source = read(`../desktop-shell/src/client/components/applets/${file}`);
    assert.doesNotMatch(source, /requestContextMenu[\s\S]{0,500}x:\s*e\.screenX/);
    assert.match(source, /x:\s*e\.clientX/);
  }
});

test("translation of title metadata never replaces structured control markup", () => {
  const translations = read("src/client/core/TranslationManager.js");
  const titleCase = translations.slice(translations.indexOf("const tooltipElements ="), translations.indexOf("// 3. Accessibility labels"));
  assert.match(titleCase, /setAttribute\("title", translatedText\)/);
  assert.doesNotMatch(titleCase, /textContent\s*=/);
});

test("dock retains the proven global pin and compositor reconciliation contracts", () => {
  const dock = read("../desktop-shell/src/client/components/panel/OsDesktopDock.js");
  const root = read("../desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  const service = read("src/server/services/DesktopWindowService.js");
  assert.match(dock, /const PIN_STORAGE_KEY = "appmage\.dock\.pinnedAppIds"/);
  assert.match(dock, /win\.launchMode === "native" && win\.appId/);
  assert.match(dock, /compositorWindow\.minimized \|\| !state\.active \? "activate" : "minimize"/);
  assert.match(root, /DesktopWindowRpc\.setAppPinned", \{ appId: data\.appId, pinned:/);
  assert.match(root, /result\?\.success !== true \|\| !Array\.isArray\(result\.pinnedAppIds\)/);
  assert.match(service, /emit\("desktop-dock-settings-updated", \[\.\.\.pinnedAppIds\]\)/);
  assert.doesNotMatch(dock, /filterWindowsForCurrentWorkspace|workspacePinnedAppIds/);
});

test("workspace indicator keeps graphical markup and a stable click target", () => {
  const workspaces = read("../desktop-shell/src/client/components/applets/WorkspacesApplet.js");
  assert.match(workspaces, /workspace-chip\$\{target\.current \? " active" : ""\}/);
  assert.match(workspaces, /workspace-chip\.active\{width:\d+px;height:8px/);
  assert.match(workspaces, /width:6px;height:6px/);
});

test("desktop refresh re-declares persistent panels as visible", () => {
  const root = read("../desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  const panelDeclarations = [...root.matchAll(/OsWindowManager\.createWindow\(\{[\s\S]*?id:\s*windowId,[\s\S]*?\}\);/g)];
  assert.ok(panelDeclarations.length >= 2);
  for (const declaration of panelDeclarations.slice(0, 2)) {
    assert.match(declaration[0], /visible:\s*true/);
  }
});

test("notification center tolerates external notifications without timestamps", () => {
  const notifications = read("../desktop-shell/src/client/components/overlays/OsNotificationCenter.js");
  assert.match(notifications, /n\.time \|\| ""/);
  assert.doesNotMatch(notifications, /<span>\$\{n\.time\}<\/span>/);
});

test("live sync preserves the clipboard helper executable contract", () => {
  const sync = fs.readFileSync(path.join(root, "../../../../scripts/sync-all.sh"), "utf8");
  assert.match(sync, /chmod 0755[^\n]*appmage-clipboard-sync/);
});

test("native lifecycle and task progress render in the compositor overlay layer", () => {
  const desktop = read("../desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  const overlay = read("../desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  assert.doesNotMatch(desktop, /socket\.on\("box-launch-status"/);
  assert.doesNotMatch(desktop, /socket\.on\("task-progress"/);
  assert.match(overlay, /socket\.on\("box-launch-status", this\._onBoxState\)/);
  assert.match(overlay, /socket\.on\("task-progress", this\._onTaskProgress\)/);
  assert.match(overlay, /os-transient-status-host/);
});

test("Android no longer uses the privileged recursive home bridge", () => {
  assert.equal(fs.existsSync(path.join(root, "../../../../mkosi.extra/usr/lib/appmage/appmage-runtime-home")), false);
});

test("login shell implements custom user select, password reveal, single caps lock, modal dialogs, and language switcher", () => {
  const login = read("../desktop-shell/src/client/components/login/OsLoginShell.js");
  // Password reveal toggle and single caps lock
  assert.match(login, /id="password-toggle-btn"/);
  assert.match(login, /input\[type="password"\]::-webkit-caps-lock-indicator/);
  assert.match(login, /caps-lock-indicator/);
  assert.match(login, /inset-inline-end:\s*42px/);
  assert.match(login, /inset-inline-end:\s*12px/);

  // Custom themed user selector
  assert.match(login, /os-custom-user-select-container/);
  assert.match(login, /id="user-select-btn"/);
  assert.match(login, /id="user-dropdown-menu"/);
  assert.match(login, /filter\(u\s*=>\s*u\.username\s*!==\s*"root"\)/);

  // In-page confirmation modal dialog
  assert.match(login, /id="login-modal-backdrop"/);
  assert.match(login, /id="modal-confirm-btn"/);
  assert.match(login, /id="modal-cancel-btn"/);
  assert.match(login, /showModalDialog\("reboot"/);
  assert.match(login, /showModalDialog\("poweroff"/);
  assert.match(login, /showModalDialog\("suspend"/);

  // Language switcher and translation
  assert.match(login, /id="lang-btn"/);
  assert.match(login, /id="lang-dropdown"/);
  assert.match(login, /data-i18n=/);
});

test("greeter settings panel removes root login and normalizes user display names", () => {
  const panel = read("../settings/src/client/components/panels/LoginScreenPanel.js");
  assert.doesNotMatch(panel, /Allow Root Login/);
  assert.doesNotMatch(panel, /greeter-allow-root/);
  assert.doesNotMatch(panel, /allowRootLogin/);
  assert.match(panel, /filter\(u\s*=>\s*u\.username\s*!==\s*"root"\)/);
  assert.match(panel, /u\.displayName\s*\|\|\s*u\.username/);
});

test("wallpaper service prevents recursive double fetching and guards in-flight rotation", () => {
  const service = read("src/server/services/WallpaperService.js");
  assert.match(service, /this\._rotating\s*=\s*\{\}/);
  assert.match(service, /if\s*\(this\._rotating\[timerKey\]\)\s*\{\s*return this\._rotating\[timerKey\]/);
  assert.match(service, /setupTimerForTarget\(target,\s*user,\s*true\)/);
  assert.match(service, /skipInitialRotation/);
});
