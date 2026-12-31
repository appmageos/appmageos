// A key that is shown in an application's menu works, in every app, and does what its entry does. (Mail showed F5 and
// Contacts showed Ctrl+A, and neither did anything.) The shell runs the entry itself, for all apps alike.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MenuKeys, parseKey } from "../src/client/components/app-shell/MenuKeys.js";

const apps = path.resolve(import.meta.dirname, "../..");
const element = (tagName = "DIV", more = {}) => ({ tagName, type: "text", getAttribute: () => null, closest: () => null, getClientRects: () => [1], ...more });

/** A window with one application menu. `app` hears the key before the shell's last listener, as an app's own handler does. */
function page(menu, { paused, modal = [] } = {}) {
  const heard = { capture: [], bubble: [] }, ran = [];
  const win = { document: { querySelectorAll: () => modal },
    addEventListener: (_type, run, capture) => { const list = heard[capture ? "capture" : "bubble"]; if (!list.includes(run)) list.push(run); },
    removeEventListener: (_type, run, capture) => { const list = heard[capture ? "capture" : "bubble"]; if (list.includes(run)) list.splice(list.indexOf(run), 1); } };
  const keys = new MenuKeys({ menu: () => menu, run: async (item) => { ran.push(item.label); await item.action(); }, paused, win });
  const press = (text, target = element(), more = {}) => {
    const event = { ...parseKey(text), target, composedPath: () => [target], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...more };
    for (const run of [...heard.capture]) run(event);
    for (const run of [...heard.bubble]) run(event);
    return event;
  };
  return { keys, win, heard, ran, press };
}
const entry = (label, shortcut, more = {}) => ({ label, shortcut, action() {}, ...more });

test("the shell runs the entry whose key is pressed, also below a submenu, and says that the key was used", () => {
  const { press, ran } = page([{ label: "File", items: [entry("New", "Ctrl+N"), entry("Sync", "F5")] }, { label: "View", children: [{ label: "More", items: [() => entry("Clear", "Ctrl+Shift+Del")] }, entry("In", "Ctrl++"), entry("Back", "Alt+Left"), entry("Month", "M")] }]);
  for (const key of ["Ctrl+N", "F5", "Ctrl+Shift+Del", "Ctrl++", "Alt+Left", "M"]) assert.equal(press(key).defaultPrevented, true, key);
  assert.deepEqual(ran, ["New", "Sync", "Clear", "In", "Back", "Month"]);
  for (const key of ["N", "Ctrl+Shift+N", "Alt+F5", "Left", "Ctrl+M"]) assert.equal(press(key).defaultPrevented, false, key);
  assert.equal(ran.length, 6);
});

test("a key that can't be cancelled is the app's alone: Ctrl+N in the Browser opened two windows", () => {
  const { press, ran, win } = page([entry("New Window", "Ctrl+N")]);
  let opened = 0;
  win.addEventListener("keydown", (event) => { event.preventDefault(); opened += 1; });
  press("Ctrl+N", element(), { cancelable: false, preventDefault() {} });
  assert.deepEqual([opened, ran], [1, []]);
});

test("an app that takes the key itself goes first, whenever it began to listen", () => {
  const { press, ran, win } = page([entry("Sync", "F5")]);
  press("F5");
  win.addEventListener("keydown", (event) => event.preventDefault());
  press("F5");
  assert.deepEqual(ran, ["Sync"], "once by the shell, once by the app, never twice");
});

test("nothing runs for a hidden or disabled entry, while typing, in a dialog, below one, or while the app is covered", () => {
  let covered = false;
  const modal = [], { press, ran, keys, heard } = page([entry("Off", "F2", { disabled: () => true }), entry("Gone", "F3", { visible: false }), { label: "Closed", disabled: true, items: [entry("In it", "F4")] }, entry("All", "Ctrl+A"), entry("Day", "D"), entry("Play", "Space"), entry("Back 5 s", "Left"), entry("Start", "Home")], { paused: () => covered, modal });
  for (const key of ["F2", "F3", "F4"]) press(key);
  for (const key of ["Ctrl+A", "D", "Space"]) press(key, element("INPUT"));
  press("D", element("SELECT")); press("Space", element("BUTTON"));
  for (const key of ["Left", "Home"]) press(key, element("INPUT", { type: "range" }));
  press("D", element("DIV", { closest: () => ({}) })); press("D", element(), { repeat: true });
  modal.push(element()); press("D"); modal.pop();
  covered = true; press("D"); covered = false;
  assert.deepEqual(ran, []);
  press("D"); press("Left"); press("Space", element("INPUT", { type: "range" }));
  assert.deepEqual(ran, ["Day", "Back 5 s", "Play"], "Space does nothing on a slider, so it is the app's");
  keys.destroy();
  assert.deepEqual([heard.capture.length, heard.bubble.length], [0, 0]);
});

test("every app's menu: each key shown is a key, is shown once, and stands on an entry that does something", () => {
  const files = execFileSync("git", ["grep", "-l", "setMenuModel(", "--", "*/src/client/*.js", ":!*/vendor/*"], { cwd: apps, encoding: "utf8" }).trim().split("\n");
  const found = {};
  for (const file of files) {
    const text = readFileSync(path.join(apps, file), "utf8");
    if (!file.endsWith("/OsAppShellBase.js")) assert.doesNotMatch(text, /^\s+(?:async )?setMenuModel\(/mu, `${file} has a menu of its own, whose keys the shell doesn't know`);
    const seen = new Set();
    for (const line of text.split("\n").filter((row) => /\blabel: /u.test(row) && /\bshortcut: "/u.test(row) && !/kind: "search"/u.test(row))) {
      const [, shown] = /\bshortcut: "([^"]*)"/u.exec(line), keys = parseKey(shown);
      assert.ok(keys && (keys.key.length === 1 || /^(?:F\d\d?|Arrow(?:Left|Right|Up|Down)|Delete|Escape|Enter|Home|End|PageUp|PageDown)$/u.test(keys.key)), `${file}: "${shown}" is no key`);
      assert.ok(!seen.has(JSON.stringify(keys)), `${file}: two entries show "${shown}"`);
      seen.add(JSON.stringify(keys));
      assert.match(line, /\b(?:action|commandId): /u, `${file}: "${shown}" does nothing`);
      (found[file.split("/")[0]] ||= []).push(shown);
    }
  }
  for (const app of ["browser", "calendar", "chat", "contacts", "mail", "media"]) assert.ok(found[app]?.length, `${app}: ${JSON.stringify(found)}`);
});

test("every dialog on an osa-modal-backdrop says that it is one, so no key acts on what is behind it", () => {
  const files = execFileSync("git", ["grep", "-l", "osa-modal-backdrop", "--", "*/src/client/*.js", ":!*/vendor/*"], { cwd: apps, encoding: "utf8" }).trim().split("\n");
  let dialogs = 0;
  for (const file of files) {
    const lines = readFileSync(path.join(apps, file), "utf8").split("\n");
    lines.forEach((line, at) => {
      if (!/class(?:Name)?\s*=\s*["'`][^"'`]*\bosa-modal-backdrop\b/u.test(line)) return;
      dialogs += 1;
      const start = lines.slice(at, at + 3).join("\n");
      assert.match(start, /role="dialog"|\("role", "dialog"\)/u, `${file}:${at + 1} has no role="dialog"`);
      assert.match(start, /aria-modal="true"|\("aria-modal", "true"\)/u, `${file}:${at + 1} has no aria-modal="true"`);
    });
  }
  assert.ok(dialogs >= 13, `${dialogs} dialogs found`);
});
