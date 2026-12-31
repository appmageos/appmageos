// A press on a tab becomes a drag only once the pointer moves. A capture taken at the press sends the click and the double
// click to the row of tabs, so a double click on a tab's title never reached the title (renaming did nothing).
import assert from "node:assert/strict";
import { test } from "node:test";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

function shell() {
  const listeners = {}, calls = [];
  const own = Object.create(OsAppShellBase.prototype);
  const row = { dataset: { tabId: "a" }, classList: { add: (name) => calls.push(`+${name}`), remove: (name) => calls.push(`-${name}`) } };
  Object.assign(own, {
    tabs: [{ id: "a" }], emit: (name) => calls.push(name), selectTab: (id) => calls.push(`select ${id}`),
    tabsHost: {
      addEventListener: (name, act) => { listeners[name] = act; }, querySelectorAll: () => [row],
      setPointerCapture: () => calls.push("capture"), releasePointerCapture: () => calls.push("release")
    }
  });
  own._setupTabDragTracking();
  const at = (clientX, buttons = 1) => ({ pointerId: 1, clientX, clientY: 5, buttons });
  return { calls, press: () => own._startTabDrag(at(10), own.tabs[0], row), move: (x, buttons) => listeners.pointermove(at(x, buttons)), up: () => listeners.pointerup(at(10, 0)) };
}

test("a click on a tab takes no capture, so its title gets the double click", () => {
  const { calls, press, move, up } = shell();
  press(); move(12); up();
  assert.deepEqual(calls.filter((call) => /capture|release/u.test(call)), []);
  assert.ok(calls.includes("select a"));
});

test("a drag captures the pointer when it starts and lets it go at the end", () => {
  const { calls, press, move, up } = shell();
  press(); move(30); move(40); up();
  assert.deepEqual(calls.filter((call) => /capture|release|reordered/u.test(call)), ["capture", "release", "tabs-reordered"]);
});

test("a press let go outside the tabs doesn't start a drag later", () => {
  const { calls, press, move } = shell();
  press(); move(60, 0); move(80, 0);
  assert.deepEqual(calls, []);
});
