// WebKitGTK reports Shift+Tab as key "Unidentified", code "Tab" (seen with real keys on a VM). The lock and the login
// screen then let the focus go, and no key reached the password field until someone clicked.
import assert from "node:assert/strict";
import test from "node:test";
import { installLatinShortcutKeys } from "../../system-ui-server/src/client/core/LatinShortcutKeys.js";
import { keepTabInside } from "../src/client/TabRing.js";

globalThis.getComputedStyle ??= () => ({ visibility: "visible" });

function lockPage() {
  const target = new EventTarget();
  let asked = 0;
  installLatinShortcutKeys(target, async () => { asked += 1; return {}; });
  const stops = ["password", "unlock", "power"].map((name) => ({ name, tabIndex: 0, getClientRects: () => [1], focus() { target.activeElement = this; } }));
  keepTabInside(target, { contains: (element) => stops.includes(element), querySelectorAll: (selector) => (selector.includes("aria-modal") ? [] : stops) });
  const press = (more) => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { ctrlKey: false, altKey: false, shiftKey: false });
    // As in a browser, the key's name can't simply be assigned.
    for (const [name, value] of Object.entries(more)) Object.defineProperty(event, name, { get: () => value, configurable: true });
    target.dispatchEvent(event);
    return { event, kept: event.defaultPrevented, at: target.activeElement?.name };
  };
  stops[0].focus();
  return { press, asked: () => asked };
}

test("Shift+Tab as WebKit reports it goes backwards and stays on the page", () => {
  const { press, asked } = lockPage();
  const back = { key: "Unidentified", code: "Tab", shiftKey: true };
  const first = press(back);
  assert.equal(first.event.key, "Tab");
  assert.deepEqual([first.kept, first.at], [true, "power"]);
  assert.equal(press(back).at, "unlock");
  assert.equal(press({ key: "Tab", code: "Tab" }).at, "power");
  assert.equal(asked(), 0, "Tab needs no keyboard layout");
});

test("another key without a name keeps its event as it is", () => {
  const { event, kept } = lockPage().press({ key: "Unidentified", code: "BrightnessUp" });
  assert.deepEqual([event.key, kept], ["Unidentified", false]);
});
