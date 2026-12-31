// The Menu key and Shift+F10 open right-click menus: WebKitGTK sends no contextmenu event for them.
// With real keys in WebKit: tests/browser/edit-menu/run.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { installMenuKey, menuPoint, setMenuKeyTarget } from "../src/client/core/MenuKey.js";
import { menuKeyProblems } from "../../../../../scripts/check-edit-menu.mjs";

const node = (name, parentElement = null, more = {}) => ({ name, tagName: "DIV", parentElement, isConnected: true,
  closest(selector) { if (selector !== "[inert]") return null; for (let at = this; at; at = at.parentElement) if (at.inert) return at; return null; },
  contains(other) { for (let at = other; at; at = at.parentElement) if (at === this) return true; return false; }, getClientRects: () => [1],
  getBoundingClientRect: () => ({ left: 10, right: 110, top: 20, bottom: 60 }), sent: [], dispatchEvent(event) { this.sent.push(event); return !this.menu; }, menu: true, ...more });

function page() {
  const body = node("body"), listeners = [], onTop = { element: null };
  const win = { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ direction: "ltr" }), document: { body, documentElement: {}, elementFromPoint: () => onTop.element }, addEventListener: (_type, run) => listeners.push(run),
    MouseEvent: class { constructor(type, init) { Object.assign(this, { type }, init); } } };
  installMenuKey(win); installMenuKey(win);
  assert.equal(listeners.length, 1);
  const press = (target, more = {}) => { const event = { key: "ContextMenu", target, composedPath: () => [target], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...more }; listeners[0](event); return event; };
  return { body, press, onTop };
}

test("both keys ask for the menu of what has the focus, once while held", () => {
  const { body, press } = page(), row = node("row", body);
  assert.equal(press(row).defaultPrevented, true);
  press(row, { key: "F10", shiftKey: true }); press(row, { repeat: true });
  assert.deepEqual(row.sent.map(({ type, clientX, clientY, bubbles, button }) => [type, clientX, clientY, bubbles, button]), [["contextmenu", 22, 52, true, 2], ["contextmenu", 22, 52, true, 2]]);
  press(row, { key: "F10" }); press(row, { ctrlKey: true }); press(row, { defaultPrevented: true });
  press(node("field", body, { tagName: "TEXTAREA" }));
  assert.equal(row.sent.length, 2, "F10 alone, a key somebody used and a text field are left alone");
  assert.equal(press(node("no menu here", body, { menu: false })).defaultPrevented, false);
});

test("a list that keeps the focus names its item; without the focus the window's list is meant", () => {
  const { body, press, onTop } = page(), list = node("list", body), item = node("item", list);
  onTop.element = item;
  let selected = item;
  const off = setMenuKeyTarget(list, () => selected);
  press(list); assert.equal(item.sent.length, 1);
  press(body); assert.equal(item.sent.length, 2);
  selected = null; press(list); assert.equal(list.sent.length, 1, "nothing selected: the empty area");
  off(); press(body); assert.equal(body.sent.length, 1);
});

test("a window that waits for an answer opens no menu, as with the mouse", () => {
  const { body, press, onTop } = page(), list = node("list", body), item = node("item", list), cover = node("cover", body);
  const off = setMenuKeyTarget(list, () => item);
  onTop.element = cover; press(body);
  assert.equal(item.sent.length, 0, "something lies over the list");
  onTop.element = item; body.inert = true; press(body); press(list);
  assert.equal(item.sent.length, 0, "the page is inert");
  body.inert = false; press(body); assert.equal(item.sent.length, 1);
  off();
});

test("the menu opens inside the visible part of the element", () => {
  assert.deepEqual(menuPoint({ left: 100, right: 300, top: 50, bottom: 74 }, 800, 600), { x: 112, y: 73 });
  assert.deepEqual(menuPoint({ left: 100, right: 300, top: 50, bottom: 74 }, 800, 600, true), { x: 288, y: 73 });
  assert.deepEqual(menuPoint({ left: 0, right: 800, top: -400, bottom: 900 }, 800, 600), { x: 12, y: 32 });
});

test("the build refuses a client without it", async () => {
  assert.equal(menuKeyProblems("export class ApplicationClient {}").length, 1);
  assert.deepEqual(menuKeyProblems(await readFile(new URL("../src/client/core/ApplicationClient.js", import.meta.url), "utf8")), []);
});
