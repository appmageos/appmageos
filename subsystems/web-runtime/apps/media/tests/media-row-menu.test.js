// The menu of a row opens each time, also right after something was chosen in the one before.
import test from "node:test";
import assert from "node:assert/strict";
import { MediaContextMenu } from "../src/client/components/shell/MediaContextMenu.js";

/** An element that is only as much of a page as the menu needs. */
function element(action = null) {
  const target = new EventTarget();
  return Object.assign(target, {
    style: {}, isConnected: true, setAttribute() {}, getAttribute: () => action, focus() {},
    items: action ? [] : ["play-next", "add-queue"].map((name) => element(name)),
    querySelectorAll() { return this.items; }, contains(one) { return one === this || this.items.includes(one); },
    remove() { this.isConnected = false; },
  });
}

test("a menu is not closed by what the one before it left behind", async () => {
  const before = { window: globalThis.window, document: globalThis.document }, added = [];
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 900, innerHeight: 700 });
  globalThis.document = { activeElement: null, createElement: () => element(), body: { appendChild() {} } };
  const settle = () => new Promise((done) => { setTimeout(done, 30); });
  /** A click on the button of a row: it opens the menu, then the click arrives at the window. */
  const open = async (title) => {
    MediaContextMenu.show({ x: 1, y: 1, item: { title, resource_path: `/m/${title}.ogg` }, queueController: { enqueueNext: () => added.push(title), enqueueLast: () => added.push(title) } });
    const menu = MediaContextMenu.activeMenu;
    window.dispatchEvent(new Event("click"));
    await settle();
    return menu;
  };
  try {
    const first = await open("one");
    first.items[0].dispatchEvent(new Event("click"));
    assert.equal(first.isConnected, false, "it closes once something is chosen");
    const second = await open("two");
    assert.equal(second.isConnected, true, "the next one stays open");
    second.items[1].dispatchEvent(new Event("click"));
    assert.deepEqual(added, ["one", "two"]);
    const third = await open("three");
    window.dispatchEvent(new Event("click"));
    assert.equal(third.isConnected, false, "a click beside it closes it");
  } finally { MediaContextMenu.close(); Object.assign(globalThis, before); }
});
