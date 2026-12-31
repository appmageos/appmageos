import test from "node:test";
import assert from "node:assert/strict";
import { focusWhenShown } from "../src/client/focusWhenShown.js";

test("a new editor gets the keyboard once it is in the page, not at the first size report of zero", () => {
  const before = [globalThis.requestAnimationFrame, globalThis.ResizeObserver];
  let report = null;
  globalThis.requestAnimationFrame = (work) => work();
  globalThis.ResizeObserver = class { constructor(work) { this.work = work; } observe() { report = this.work; } disconnect() { report = null; } };
  try {
    const container = { offsetHeight: 0 };
    let focused = 0;
    const focus = () => { if (container.offsetHeight > 0) focused += 1; }; // a hidden element takes no focus
    focusWhenShown(container, focus);
    report([]);
    assert.equal(focused, 0);
    container.offsetHeight = 600;
    report?.([]);
    assert.equal(focused, 1, "the size came later");
    assert.equal(report, null, "asked no longer");
    focusWhenShown(container, focus);
    assert.equal(focused, 2, "already there: at once");
  } finally { [globalThis.requestAnimationFrame, globalThis.ResizeObserver] = before; }
});
