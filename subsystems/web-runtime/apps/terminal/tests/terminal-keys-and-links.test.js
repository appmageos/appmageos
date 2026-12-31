// Spec: ../docs/usage.md, "Keys" and "Links".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TerminalSurface, webAddresses, zoomKey } from "../../system-ui-server/src/client/components/terminal/TerminalSurface.js";
import { TerminalPanel } from "../../system-ui-server/src/client/components/terminal/TerminalPanel.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
import { OsTerminalApp } from "../src/client/components/OsTerminalApp.js";

const key = (name, more = {}) => ({ type: "keydown", key: name, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
  preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...more });

function surface(size = "13px") {
  globalThis.document ??= {};
  globalThis.document.documentElement ??= {};
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => size });
  return Object.assign(Object.create(TerminalSurface.prototype), { terminal: { options: {} }, emit(name, value) { (this.told ||= []).push([name, value]); }, scheduleFit() { this.fitted = (this.fitted || 0) + 1; } });
}

/** An xterm buffer of these rows; a row that starts with "~" goes on from the one before it. */
function buffer(width, ...rows) {
  const lines = rows.map(row => {
    const cells = [];
    for (const character of row.replace(/^~/u, "")) {
      const wide = /\p{Script=Han}/u.test(character);
      cells.push({ getChars: () => character, getWidth: () => (wide ? 2 : 1) });
      if (wide) cells.push({ getChars: () => "", getWidth: () => 0 });
    }
    while (cells.length < width) cells.push({ getChars: () => "", getWidth: () => 1 });
    return { isWrapped: row.startsWith("~"), length: cells.length, getCell: column => cells[column] };
  });
  return { getLine: row => lines[row] };
}
const texts = (screen, line) => webAddresses(screen, line).map(found => found.text);

test("F2 and Shift+F2 reach the program, and renaming a tab has a key of its own", async () => {
  const item = surface();
  assert.equal(item.handleTerminalKey(key("F2")), true);
  assert.equal(item.handleTerminalKey(key("F2", { shiftKey: true })), true);
  assert.equal(item.handleTerminalKey(key("R", { ctrlKey: true, shiftKey: true })), false, "the app gets it");
  const hotkeys = {};
  OsTerminalApp.prototype.registerHotkeys.call({ t: text => text, registerHotkey: (name, combo) => { hotkeys[name] = combo; } });
  assert.deepEqual(hotkeys["rename-tab"], { key: "r", ctrlKey: true, shiftKey: true });
  assert.ok(!Object.values(hotkeys).some(combo => /^F\d+$/u.test(combo.key)), "no function key is taken from the program");
});

test("Ctrl+Shift+T opens a tab at once also where the button opens a menu", () => {
  const did = [], hotkeys = {};
  const app = Object.assign(Object.create(OsAppShellBase.prototype), { config: { appId: "org.appmage.Terminal" }, t: text => text,
    registerHotkey: (name, combo, _text, run) => { hotkeys[name] = { combo, run }; } });
  app.registerStandardTabsHotkeys();
  app.enableAddTab(() => did.push("menu"), { openTab: () => did.push("tab") });
  assert.deepEqual(hotkeys["shell-new-tab"].combo, { key: "t", ctrlKey: true, shiftKey: true });
  hotkeys["shell-new-tab"].run();
  app._addTabCallback();
  app.enableAddTab(() => did.push("only"));
  hotkeys["shell-new-tab"].run();
  assert.deepEqual(did, ["tab", "menu", "only"], "an app whose button opens a tab stays as it is");
});

test("the zoom keys change the size once, and end in the terminal", () => {
  const item = surface();
  for (const [name, more, size] of [["+", { shiftKey: true }, 14], ["=", {}, 15], ["+", {}, 16], ["-", {}, 15], ["0", {}, 13]]) {
    const event = key(name, { ctrlKey: true, ...more });
    assert.equal(item.handleTerminalKey(event), false);
    assert.ok(event.prevented && event.stopped, name);
    assert.equal(item.terminal.options.fontSize, size, name);
  }
  assert.equal(item.fitted, 5, "the program learns the new number of columns");
  for (const event of [key("-"), key("_", { ctrlKey: true, shiftKey: true }), key("0", { altKey: true, ctrlKey: true }), key("+", { ctrlKey: true, type: "keyup" })]) assert.equal(zoomKey(event), null);
});

test("the zoom stays within its limits and on top of the size in Settings", () => {
  const item = surface("39px");
  assert.deepEqual([item.zoom("in"), item.zoom("in"), item.zoom("in"), item.zoom("out")], [40, 40, 40, 39], "keys pressed at the limit are not counted");
  item.zoom("in");
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "20px" });
  assert.equal(item.fontSize(), 21);
});

test("the size is kept for the profile of the tab, saved once, and there again in the next window", async () => {
  const item = surface(), saved = [];
  Object.assign(item, { prepare: async () => {}, dismissPrompt() {} });
  Object.assign(item.terminal, { reset() {}, focus() {} });
  const panel = Object.assign(Object.create(TerminalPanel.prototype), { settings: { textZoom: { work: 5 } }, surfaceComponent: item, sessions: [], config: {},
    rpc: async (_method, patch) => { saved.push(patch); return { renderer: "auto", textZoom: { work: 5 } }; }, emit() {}, log: { warn() {} } });
  item.emit = (name, value) => { if (name === "zoomChanged") panel.keepZoom(value.steps); };
  await item.connect({ id: "1", profile: "default" }, panel.settings);
  item.zoom("in"); item.zoom("in"); item.zoom("in"); item.zoom("out");
  await item.connect({ id: "2", profile: "work" }, panel.settings);
  assert.equal(item.fontSize(), 18, "another profile has its own size");
  await item.connect({ id: "3", profile: "default" }, panel.settings);
  assert.equal(item.fontSize(), 15);
  assert.deepEqual(saved, [], "not at every key");
  item.prepare = async () => { item.zoom("in"); };
  await item.connect({ id: "2", profile: "work" }, { textZoom: { work: 5 } });
  assert.equal(item.fontSize(), 19, "a key pressed while the terminal is still opening counts");
  Object.assign(item, { prepare: async () => {} });
  item.zoom("out");
  await panel.updateSettings({ renderer: "auto" });
  assert.equal(panel.settings.textZoom.default, 2, "saving another setting doesn't lose it");
  await panel.saveZoom();
  assert.deepEqual(saved.slice(1), [{ textZoom: { profile: "default", steps: 2 } }, { textZoom: { profile: "work", steps: 5 } }]);
  await panel.saveZoom();
  assert.equal(saved.length, 3, "nothing new, nothing saved");
});

test("a plain web address is a link, without the punctuation around it", () => {
  assert.deepEqual(texts(buffer(80, "Open http://localhost:5173/ now, or see https://example.org/a?b=1&c=2."), 1), ["http://localhost:5173/", "https://example.org/a?b=1&c=2"]);
  assert.deepEqual(texts(buffer(80, "(https://example.org/x) [https://example.org/y] <https://example.org/z>"), 1), ["https://example.org/x", "https://example.org/y", "https://example.org/z"]);
  assert.deepEqual(texts(buffer(80, "https://en.wikipedia.org/wiki/Bun_(food)"), 1), ["https://en.wikipedia.org/wiki/Bun_(food)"]);
  assert.deepEqual(texts(buffer(80, "ftp://example.org file:///etc/passwd javascript:alert(1) example.org https://"), 1), []);
});

test("an address over several lines is one link on each of them, and cells are counted, not characters", () => {
  const screen = buffer(10, "go https://", "~example.or", "~g/login ok", "https://a.b");
  for (const line of [1, 2, 3]) assert.deepEqual(webAddresses(screen, line), [{ text: "https://example.org/login", range: { start: { x: 4, y: 1 }, end: { x: 7, y: 3 } } }], `line ${line}`);
  assert.deepEqual(texts(screen, 4), ["https://a.b"], "a line of its own");
  assert.deepEqual(webAddresses(buffer(40, "日本 https://a.b/c"), 1)[0].range, { start: { x: 6, y: 1 }, end: { x: 18, y: 1 } });
});

/** Enough of a page for the question: elements that remember what was put in them. */
function page() {
  const make = tag => ({ tag, dir: "", children: [], heard: {}, setAttribute() {}, remove() { this.removed = true; }, focus() { page.focused = this; },
    append(...parts) { this.children.push(...parts); }, appendChild(part) { this.children.push(part); }, addEventListener(name, run) { this.heard[name] = run; },
    get textContent() { return this.children.map(part => part.textContent ?? part).join(""); }, set textContent(text) { this.children = [text]; } });
  const all = part => (typeof part === "string" ? [] : [part, ...part.children.flatMap(all)]);
  const opened = [], shown = [];
  const item = Object.assign(Object.create(TerminalSurface.prototype), { t: text => text, focus() {}, container: { appendChild: part => shown.push(part) },
    appClient: { platform: { openExternalUrl: async url => { opened.push(url); } } }, el: (tag, className) => Object.assign(make(tag), { className }) });
  const find = name => all(shown.at(-1)).find(part => String(part.className).split(" ").includes(name));
  return { item, opened, shown, find };
}

test("a click opens nothing; Cancel opens nothing; Open opens exactly the address that was shown", async () => {
  for (const [uri, address, host] of [
    ["https://example.org/a?b=1", "https://example.org/a?b=1", "example.org"],
    [`https://example.org/${"x".repeat(5000)}/end`, `https://example.org/${"x".repeat(5000)}/end`, "example.org"],
    ["https://known.example@other.example:8443/", "https://known.example@other.example:8443/", "other.example:8443"],
    ["https://example.org/\u202egnp.exe\u200b\u2066", "https://example.org/%E2%80%AEgnp.exe%E2%80%8B%E2%81%A6", "example.org"],
    ["https://ex\u0430mple.org/", "https://xn--exmple-4nf.org/", "xn--exmple-4nf.org"]
  ]) {
    const { item, opened, shown, find } = page();
    item.confirmOpenLink(uri);
    assert.equal(shown.length, 1);
    assert.deepEqual([find("ots-prompt-detail").textContent, find("ots-prompt-host").textContent, find("ots-prompt-detail").dir], [address, host, "ltr"]);
    assert.equal(page.focused, find("ots-prompt-cancel"));
    find("ots-prompt-cancel").heard.click();
    assert.deepEqual(opened, []);
    item.confirmOpenLink(uri);
    find("ots-prompt-confirm").heard.click();
    assert.deepEqual(opened, [address]);
  }
  const { item, opened, shown, find } = page();
  item.confirmOpenLink("javascript:alert(1)");
  assert.equal(shown.length, 0);
  item.confirmOpenLink("https://example.org/" + "x".repeat(9000));
  assert.match(find("ots-prompt-message").textContent, /too long/u);
  assert.equal(find("ots-prompt-confirm"), undefined);
  assert.deepEqual(opened, []);
});

test("plain addresses and those a program marks take the same way", async () => {
  const source = await readFile(new URL("../../system-ui-server/src/client/components/terminal/TerminalSurface.js", import.meta.url), "utf8");
  assert.match(source, /registerLinkProvider\(\{[\s\S]{0,200}\.\.\.found, \.\.\.link/u);
  assert.equal(source.match(/activate:/gu).length, 1, "one way to open a link");
});

test("output made to be slow to read does not hold up the window, and no part of an address is a link", () => {
  const started = performance.now();
  assert.deepEqual(texts(buffer(8000, `https://example.org/${")".repeat(7000)}`), 1), ["https://example.org/"]);
  assert.deepEqual(texts(buffer(9000, `https://example.org/${"x".repeat(8500)}`), 1), []);
  assert.ok(performance.now() - started < 400, "the time grows with the length, not with its square");
  const long = buffer(10, "https://e.", ...Array(60).fill("~xxxxxxxxxx"));
  for (const line of [1, 30, 61]) assert.deepEqual(texts(long, line), [], `line ${line}`);
});

test("every menu entry of the Terminal is in the dictionaries", async () => {
  const source = await readFile(new URL("../src/client/components/OsTerminalApp.js", import.meta.url), "utf8");
  const labels = new Set([...source.matchAll(/labelKey: "([^"]+)"/gu)].map(match => match[1]));
  for (const language of ["en", "es", "ar", "hi", "ta"]) {
    const words = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    assert.deepEqual([...labels].filter(label => !(label in words)), [], language);
  }
});

test("while somebody writes in the find bar, a click or a return to the window leaves the keyboard there", async () => {
  const field = {}, shell = {}, had = globalThis.document;
  const searching = (hidden, active) => { globalThis.document = { activeElement: active }; return TerminalPanel.prototype.isSearching.call({ searchBar: { hidden, contains: (element) => element === field } }); };
  try { assert.deepEqual([searching(false, field), searching(false, shell), searching(true, field)], [true, false, false]); } finally { globalThis.document = had; }
  // The live script types into the field with a real keyboard; here: no listener goes round the check.
  const source = await readFile(new URL("../src/client/components/OsTerminalApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /addEventListener\([^\n]*focusTerminal\)|_onWindowFocus = focusTerminal/u);
});
