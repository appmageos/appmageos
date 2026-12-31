// All overlay surfaces share one window. When one opens another (the launcher the Screenshot tool), the window gives the keyboard
// back and takes it again. That loss is heard while the second one is still opening, and must not close it.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

/** The page's own listeners, as initialize() binds them, on a view that only knows what they use. */
const lose = ({ age, opening = false }) => {
  let closed = 0;
  const view = Object.assign(Object.create(OsSystemOverlay.prototype), {
    activeOverlay: "screenshot", _lastOpenTime: Date.now() - age, _transitioning: opening ? new Promise(() => {}) : null,
    log: { info() {}, debug() {} }, closeActiveSurface() { closed += 1; }
  });
  view.focusWasLost();
  return closed;
};

test("a loss that is heard while the next surface opens does not close it", () => assert.equal(lose({ age: 6000, opening: true }), 0));
test("a loss right after opening does not close it", () => assert.equal(lose({ age: 30 }), 0));
test("a later loss closes what is open", () => assert.equal(lose({ age: 6000 }), 1));
