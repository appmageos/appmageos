#!/usr/bin/env node
// Closing never loses work (app-spec.md, "Closing never loses work"): every way to close a window
// asks through one guard, core/UnsavedWorkGuard.js on the page and close_guard.rs in the shell.
// This fails the build (and `just sync`) on an app that goes around it:
//   - it sets the close hooks itself, or calls window.close() / AppMageWindow.close() for its window;
//   - it answers the guard's place (confirmClose, handleAppRequestClose) instead of unsavedWork();
//   - it asks in its own way (confirmContentClose) and is not the Browser, whose pages must be asked;
//   - it says a close is already confirmed, or destroys a window instead of closing it;
//   - it says what is unsaved without saying how to save it (or the reverse);
//   - its window does not use the shared shell, so nothing would ask;
//   - a native window closes without close_guard.rs;
//   - it puts a save off with a timer and nothing sends that save when the window closes first.
// Run: node scripts/check-close-guard.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = "system-ui-server";

/** Windows that are not app windows with work in them: the desktop itself and background programs. */
const NOT_APP_WINDOWS = new Set(["desktop-shell", "user-session-server", "machine-agent", "whatsapp-bridge", SHARED]);
/** Uses of these words that close something other than the app's own window, with the reason. */
const ALLOWED = new Map([
  ["browser/src/client/BrowserPageControl.js", "text about web pages that close themselves"],
  ["desktop-shell/src/client/components/desktop/AppWindowOptionsBridge.js", "tray Quit: the shell's destroy_window asks close_guard.rs"],
  ["desktop-shell/src/client/components/desktop/OsDesktopRoot.js", "panels, the dock and hidden resident windows: destroy_window asks close_guard.rs"],
  ["desktop-shell/src/client/PanelWindows.js", "panels only, which hold no work; destroy_window asks close_guard.rs"],
  ["desktop-shell/src/client/RemoteSignSurfaces.js", "the sign of a remote session: a line of the shell with no work in it"],
]);

const RULES = [
  [/__appRequestClose\s*=|__appmageConfirmClose\s*=/u, "sets the close hook itself; say what is unsaved in unsavedWork()"],
  [/\bwindow\.close\s*(?:\?\.)?\(/u, "closes with window.close(); call this.closeWindow()"],
  [/AppMageWindow\s*\??\.\s*close\s*(?:\?\.)?\(/u, "closes the window itself; call this.closeWindow()"],
  [/^\s*(?:async\s+)?(?:handleAppRequestClose|confirmClose|_closeForReal)\s*\([^)]*\)\s*\{/mu, "replaces the close question; override unsavedWork() and saveUnsavedWork()"],
  [/(?:^|[^.\w])(?:get\s+)?unsavedGuard\s*(?:\(\)\s*\{|=[^=])/mu, "replaces the guard"],
  [/["']close["']\s*,\s*\{[^}]*\bconfirmed\b/u, "says the close was confirmed; only the guard may"],
  [/\bdestroyWindow\s*\(/u, "destroys a window without asking"],
];

/** Saves that wait for a timer, with what happens to them when the window closes first. */
export const LATE_SAVES = new Map([
  ["browser/src/client/components/OsBrowserApp.js", "the session: beforeunload saves it at once; a click on a tab: 32 ms, and its session is that one"],
  ["desktop-shell/src/client/components/desktop/OsDesktopCanvas.js", "the desktop has no window to close; its icons are saved after 250 ms"],
  ["media/src/client/MediaPlaybackController.js", "keepLastChanges() in OsMediaApp.js"],
  ["screenshot/src/client/components/ScreenshotTool.js", "savePersisted() when the tool closes; its page is the desktop's and stays"],
  ["settings/src/client/components/SettingsChangeSaver.js", "unsavedWork() in OsSettingsApp.js: the window waits for the save"],
  ["studio/src/client/components/OsStudioApp.js", "keepLastChanges() in the same file"],
  ["studio/src/client/preview/MediaStore.js", "when a cached preview was last used: only decides which one is dropped first"],
  ["system-ui-server/src/client/components/app-shell/AppViewState.js", "keepLastChanges() in OsAppShellBase.js"],
  ["system-ui-server/src/client/components/app-shell/OsAppShellBase.js", "keepLastChanges() for the tabs; a draft belongs to unsavedWork() until it is saved"],
  ["system-ui-server/src/client/components/terminal/TerminalPanel.js", "keepLastChanges() in OsAppShellBase.js, through terminalPanels()"],
  ["system-ui-server/src/client/core/DraftSession.js", "unsavedWork() of the apps that use it (Chat, the Assistant): the window waits for flush()"],
]);
const TIMER = /\b(?:setTimeout|setInterval|requestIdleCallback)\s*\(/gu;
const SAVES = /\b(?:\w*(?:[sS]ave|[pP]ersist|[fF]lush|(?<!re)[sS]tore)(?=[A-Z(?])\w*\s*(?:\?\.)?\(|\w+Rpc\.(?:set|save|update|patch|write)|localStorage\??\.setItem)/u;
/** The timer is given the function itself: setTimeout(this.save, 400). */
const SAVES_BY_NAME = /^\s*(?:this\.)?#?\w*(?:[sS]ave|[pP]ersist|[fF]lush|(?<!re)[sS]tore)(?:[A-Z]\w*)?(?:\.bind\(this\))?\s*,/u;

/** What stands between the bracket at `open` and its partner; text in quotes and templates is skipped over. */
export function insideBrackets(code, open) {
  let depth = 0;
  for (let at = open; at < code.length; at += 1) {
    const char = code[at];
    if (char === "\"" || char === "'" || char === "`") {
      for (at += 1; at < code.length && code[at] !== char; at += 1) if (code[at] === "\\") at += 1;
    } else if (char === "(") depth += 1;
    else if (char === ")" && (depth -= 1) === 0) return code.slice(open + 1, at);
  }
  return code.slice(open + 1);
}

/** The places in one source file where a timer saves. */
export function lateSaves(text) {
  const code = strip(text);
  return [...code.matchAll(TIMER)].filter((found) => {
    const body = insideBrackets(code, found.index + found[0].length - 1);
    return SAVES.test(body) || SAVES_BY_NAME.test(body);
  }).map((found) => lineOf(code, found.index));
}

/** Saves put off with a timer in one source file that LATE_SAVES doesn't explain. */
export function checkLateSaves(name, text) {
  if (LATE_SAVES.has(name)) return [];
  return lateSaves(text).map((line) => `${name}:${line}: saves after a timer, so a window that closes first loses it; send it in keepLastChanges() (or unsavedWork()) and say so in LATE_SAVES`);
}

const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/gu, "$1");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** The problems in one app source file. `name` is relative to apps/. */
export function checkAppSource(name, text) {
  if (ALLOWED.has(name)) return [];
  const code = strip(text);
  const problems = [];
  for (const [rule, why] of RULES) {
    const found = rule.exec(code);
    // A word that calls a method of the class being defined keeps the leading line break.
    if (found) problems.push(`${name}:${lineOf(code, found.index + (/^\s*/u.exec(found[0])?.[0].length || 0))}: ${why}`);
  }
  const defines = (method) => new RegExp(`^\\s*(?:async\\s+)?${method}\\s*\\([^)]*\\)\\s*\\{`, "mu").test(code);
  if (defines("confirmContentClose") && !name.startsWith("browser/")) problems.push(`${name}: confirmContentClose() is for the Browser's web pages; override unsavedWork() and saveUnsavedWork()`);
  if (defines("unsavedWork") !== defines("saveUnsavedWork")) problems.push(`${name}: unsavedWork() and saveUnsavedWork() come together`);
  return problems;
}

/** The problems in the shell's window code: { "supervisor.rs": text, ... }. */
export function checkShellSources(files) {
  const problems = [];
  const need = (file, pattern, why) => { if (!pattern.test(files[file] || "")) problems.push(`shell/src/${file}: ${why}`); };
  need("supervisor.rs", /connect_close_request\(move \|win\| \{\s*if !closing_on_close\.get\(\) && !crate::close_guard::may_close\(win\) \{/u, "the close request must ask close_guard::may_close before anything else");
  need("supervisor.rs", /close_guard::register\(window\)/u, "setup_window_bridge must register the window with close_guard");
  need("supervisor.rs", /Some\("close"\) => crate::close_guard::close_from_page\(/u, "the page's close must go through close_guard");
  need("desktop.rs", /"destroy_window" => \{[\s\S]{0,1600}?close_guard::destroy\(/u, "destroy_window must go through close_guard");
  // Closing a window that is not the shell's own surface: only supervisor.rs and the tray option decide.
  for (const [file, text] of Object.entries(files)) {
    if (["supervisor.rs", "app_window_options.rs", "close_guard.rs"].includes(file)) continue;
    const code = strip(text).split("#[cfg(test)]")[0];
    const at = code.search(/\.connect_close_request\(/u);
    if (at !== -1) problems.push(`shell/src/${file}:${lineOf(code, at)}: handles a close itself; use install_webview_close_teardown(.., on_close)`);
  }
  return problems;
}

async function filesUnder(dir, ext) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === "vendor" || entry.name === "vendors" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full, ext)));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

export async function checkRepository(root = ROOT) {
  const apps = path.join(root, "subsystems/web-runtime/apps");
  const problems = [];
  const late = new Set();
  for (const app of await readdir(apps)) {
    for (const file of await filesUnder(path.join(apps, app, "src/client"), ".js")) {
      const name = path.relative(apps, file).split(path.sep).join("/");
      const text = await readFile(file, "utf8");
      problems.push(...checkLateSaves(name, text));
      if (LATE_SAVES.has(name) && lateSaves(text).length) late.add(name);
    }
    if (app === SHARED) continue;
    const files = await filesUnder(path.join(apps, app, "src/client"), ".js");
    let shell = false;
    for (const file of files) {
      const text = await readFile(file, "utf8");
      if (/extends\s+OsAppShellBase\b/u.test(text)) shell = true;
      problems.push(...checkAppSource(path.relative(apps, file).split(path.sep).join("/"), text));
    }
    if (files.length && !shell && !NOT_APP_WINDOWS.has(app) && !WITHOUT_SHELL.has(app)) problems.push(`${app}: its window does not extend OsAppShellBase, so nothing asks before it closes`);
  }
  for (const name of LATE_SAVES.keys()) if (!late.has(name)) problems.push(`${name}: no save waits for a timer there any more; take it off LATE_SAVES`);
  const src = path.join(root, "subsystems/web-runtime/shell/src");
  const shellFiles = {};
  for (const file of await filesUnder(src, ".rs")) shellFiles[path.basename(file)] = await readFile(file, "utf8");
  problems.push(...checkShellSources(shellFiles));
  return problems;
}

/** Apps whose window does not use the shared shell yet, with what covers them meanwhile. */
const WITHOUT_SHELL = new Map([
  ["screenshot", "an overlay and an editor of its own; its unsaved capture joins the guard with the Screenshot work"],
]);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = await checkRepository();
  if (problems.length) {
    process.stderr.write(`Closing never loses work (scripts/check-close-guard.mjs):\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write("check-close-guard: every way to close a window asks first\n");
}
