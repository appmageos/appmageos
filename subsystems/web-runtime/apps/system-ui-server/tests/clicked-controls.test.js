// Space right after a click on Cut cut a second time in Studio: the button had kept the focus. In an app where Space or
// Enter does something, a mouse click on a tool button gives the focus back; a button reached with Tab keeps both keys.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const APPS = path.resolve(import.meta.dirname, "../..");
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A page with one focus, and elements that match the few selectors in use. */
async function open() {
  const handlers = [];
  const page = {
    addEventListener: (type, run, capture) => handlers.push([type, run, capture]),
    removeEventListener: (type, run) => { const at = handlers.findIndex(([name, fn]) => name === type && fn === run); if (at >= 0) handlers.splice(at, 1); },
    querySelector: () => null, body: null, activeElement: null,
  };
  const make = (tagName, { parent = null, ...attributes } = {}) => {
    const node = {
      tagName, parent, isConnected: true, type: attributes.type, attributes,
      getAttribute: (name) => attributes[name] ?? null,
      matches: (list) => list.split(",").some((one) => {
        const [, tag, name, value] = /^\s*([a-z]*)(?:\[([a-z-]+)="([^"]+)"\])?\s*$/u.exec(one);
        return (!tag || tag === tagName.toLowerCase()) && (!name || attributes[name] === value);
      }),
      closest: (list) => { for (let at = node; at; at = at.parent) if (at.matches(list)) return at; return null; },
      focus() { page.activeElement = node; }, blur() { if (page.activeElement === node) page.activeElement = page.body; },
    };
    return node;
  };
  page.body = page.activeElement = make("BODY");
  const kept = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, Element: globalThis.Element };
  Object.assign(globalThis, { document: page, window: { ...(kept.window || {}) }, localStorage: { getItem: () => null, setItem() {} }, Element: class {} });
  const { HotkeyManager } = await import("../src/client/core/HotkeyManager.js");
  const hotkeys = new HotkeyManager({}), ran = { cut: 0, play: 0 };
  const send = (type, event) => { for (const [name, run] of [...handlers]) if (name === type) run(event); };
  const key = (value) => {
    const target = page.activeElement, event = { key: value, target, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, preventDefault() { this.defaultPrevented = true; } };
    send("keydown", event);
    if (!event.defaultPrevented && target.tagName === "BUTTON") target.press?.();   // what the browser does
  };
  /** A real click: the button takes the focus, then its own handler runs. */
  const click = async (target, { detail = 1, run = () => target.press?.() } = {}) => {
    if (detail) { send("pointerdown", { target }); (target.closest("button") || target).focus(); }
    send("click", { target, detail });
    run();
    await wait();
  };
  return { page, make, hotkeys, ran, key, click, close() { hotkeys.destroy(); Object.assign(globalThis, kept); assert.deepEqual(handlers, []); } };
}

/** Studio's part: Space plays, Cut cuts. */
async function studio() {
  const screen = await open(), { make, hotkeys, ran } = screen;
  hotkeys.register("preview-play", { key: " " }, "Play", () => { ran.play += 1; });
  const cut = make("BUTTON"), timeline = make("DIV", { tabindex: "0" });
  cut.press = () => { ran.cut += 1; };
  return Object.assign(screen, { cut, timeline });
}

test("Space after a click on Cut plays, and does not cut again", async () => {
  const { page, make, ran, key, click, cut, timeline, close } = await studio();
  try {
    await click(cut); key(" ");
    assert.deepEqual(ran, { cut: 1, play: 1 });
    timeline.focus();
    await click(make("I", { parent: cut }), { run: cut.press });
    assert.equal(page.activeElement, timeline, "the timeline that had the focus has it again");
    key(" ");
    assert.deepEqual(ran, { cut: 2, play: 2 });
  } finally { close(); }
});

test("a button reached with Tab keeps Enter and Space, also after they pressed it", async () => {
  const { page, ran, key, click, cut, close } = await studio();
  try {
    cut.focus();
    key(" "); key("Enter");
    await click(cut, { detail: 0, run() {} });   // the click that the browser makes of a key
    assert.equal(page.activeElement, cut);
    assert.deepEqual(ran, { cut: 2, play: 0 });
  } finally { close(); }
});

test("the focus stays where the click put it, in dialogs, forms and menus, and on fields", async () => {
  const { page, make, click, cut, timeline, close } = await studio();
  try {
    const field = make("INPUT", { type: "text" });
    await click(cut, { run: () => field.focus() });
    assert.equal(page.activeElement, field, "the button opened something");
    await click(cut);
    assert.equal(page.activeElement, page.body, "a text field does not get the keys back by itself");
    for (const parent of [make("DIV", { role: "dialog" }), make("DIV", { role: "menu" }), make("FORM")]) {
      const inside = make("BUTTON", { parent });
      await click(inside);
      assert.equal(page.activeElement, inside, parent.tagName);
    }
    for (const kept of [make("INPUT", { type: "checkbox" }), make("INPUT", { type: "range" }), make("SELECT"), make("A", { href: "https://example.org/" }), make("BUTTON", { "aria-expanded": "true" })]) {
      await click(kept);
      assert.equal(page.activeElement, kept, kept.tagName);
    }
    timeline.focus();
    await click(cut, { run: () => { cut.isConnected = false; page.activeElement = page.body; } });
    assert.equal(page.activeElement, timeline, "the toolbar was drawn again");
  } finally { close(); }
});

test("an app without such a key keeps the focus on the clicked button; one that says so gives it back", async () => {
  const { page, make, hotkeys, click, close } = await open(), button = make("BUTTON");
  try {
    hotkeys.register("save", { key: "s", ctrlKey: true }, "Save", () => {});
    hotkeys.register("send", { key: "Enter", ctrlKey: true }, "Send", () => {});
    await click(button);
    assert.equal(page.activeElement, button);
    hotkeys.useSpace();
    await click(button);
    assert.equal(page.activeElement, page.body);
  } finally { close(); }
});

test("every app where Space plays, pans or takes a picture is covered", async () => {
  const source = (file) => readFile(path.join(APPS, file), "utf8");
  for (const file of ["studio/src/client/components/OsStudioApp.js", "camera/src/client/components/OsCameraApp.js"]) assert.match(await source(file), /\{ key: " " \}/u, file);
  assert.match(await source("photos/src/client/components/OsPhotosApp.js"), /\{ key: "Enter" \}/u);
  for (const file of ["draw/src/client/components/OsDrawApp.js", "media/src/client/components/OsMediaApp.js"]) assert.match(await source(file), /hotkeys\?\.useSpace\?\.\(\)/u, file);
});
