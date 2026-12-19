import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserToolbar } from "../src/client/components/OsBrowserToolbar.js";

// Page-load progress bar: reset per navigation, monotonic, per tab, honest completion.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Short timings so the fade/grace paths run in tests; the trickle is slowed so it never masks a value.
const timing = { trickleMs: 10_000, finishHoldMs: 5, fadeMs: 5, graceMs: 30, silenceMs: 10_000 };

async function mountBar(component) {
  const bar = await component.initializeChild(new OsBrowserToolbar({ bus: component.bus, progressTiming: timing }));
  await bar.render();
  // Record every inline style write so the transition sequence can be checked.
  const writes = [];
  const style = {};
  bar.progressBar.style = new Proxy(style, { set(target, key, value) { target[key] = value; writes.push([key, value]); return true; } });
  return { bar, el: bar.progressBar, style, writes };
}
const scale = el => Number(/scaleX\(([\d.]+)\)/.exec(el.style.transform)?.[1] ?? NaN);
const native = (component, tabId, progress) => component.bus.emit("tab:progress", { tabId, progress });
const finished = (component, tabId) => {
  native(component, tabId, 1);
  component.bus.emit("tab:loading", { tabId, isLoading: false, canGoBack: true, canGoForward: false });
};

test("a new navigation after a finished one starts from 0 without sliding down from full", async () => withBrowser(async ({ component }) => {
  const { bar, el, style, writes } = await mountBar(component);
  bar.setActiveTab("t1");
  component.bus.navigate("t1", "https://one.example/");
  native(component, "t1", 0.5);
  finished(component, "t1");
  assert.equal(scale(el), 1, "completion shows a full bar");

  writes.length = 0;
  component.bus.navigate("t1", "https://two.example/");
  const transforms = writes.filter(([key]) => key === "transform");
  assert.deepEqual(transforms[0], ["transform", "scaleX(0)"], "the first write resets to 0");
  const resetAt = writes.findIndex(([key]) => key === "transform");
  assert.equal(writes.slice(0, resetAt).filter(([key]) => key === "transition").at(-1)?.[1], "none", "the reset happens with the transition disabled");
  assert.equal(style.transition, "", "the transition is re-enabled after the reset");
  const values = transforms.map(([, value]) => Number(/scaleX\(([\d.]+)\)/.exec(value)[1]));
  for (let i = 1; i < values.length; i++) assert.ok(values[i] >= values[i - 1], `no downward step: ${values}`);
  assert.equal(el.dataset.loading, "true");
  assert.ok(scale(el) < 0.3, "a fresh navigation shows a small start value, not the old full bar");

  assert.equal(el.getAttribute("role"), "progressbar");
  assert.equal(el.getAttribute("aria-valuemin"), "0");
  assert.equal(el.getAttribute("aria-valuemax"), "100");
  native(component, "t1", 0.6);
  assert.equal(el.getAttribute("aria-valuenow"), "60");
}));

test("values below the current one are ignored within a navigation", async () => withBrowser(async ({ component }) => {
  const { bar, el } = await mountBar(component);
  bar.setActiveTab("t1");
  component.bus.navigate("t1", "https://one.example/");
  native(component, "t1", 0.6);
  native(component, "t1", 0.4);
  assert.equal(scale(el), 0.6);
  native(component, "t1", 0.8);
  assert.equal(scale(el), 0.8);
}));

test("late events from the previous navigation are ignored", async () => withBrowser(async ({ component }) => {
  const { bar, el } = await mountBar(component);
  bar.setActiveTab("t1");
  component.bus.navigate("t1", "https://slow.example/");
  native(component, "t1", 0.6);
  component.bus.navigate("t1", "https://next.example/");
  native(component, "t1", 0.7);
  assert.ok(scale(el) < 0.6, `old progress does not move the new navigation (${scale(el)})`);
  finished(component, "t1");
  assert.equal(el.dataset.loading, "true", "the old navigation's Finished does not end the new one");
  assert.ok(scale(el) < 1);

  native(component, "t1", 0.1);
  native(component, "t1", 0.5);
  assert.equal(scale(el), 0.5, "the new load's own progress drives the bar");
  await sleep(timing.graceMs * 2);
  assert.equal(el.dataset.loading, "true", "the stale Finished stays dropped once the new load is confirmed");
  finished(component, "t1");
  assert.equal(scale(el), 1);
}));

test("a Finished that arrives alone after a mid-load navigation completes only after the grace period", async () => withBrowser(async ({ component }) => {
  const { bar, el, style } = await mountBar(component);
  bar.setActiveTab("t1");
  component.bus.navigate("t1", "https://slow.example/");
  native(component, "t1", 0.6);
  component.bus.navigate("t1", "https://fast.example/");
  finished(component, "t1");
  assert.equal(el.dataset.loading, "true", "not done yet: it may belong to the old navigation");
  await sleep(timing.graceMs + 20);
  assert.equal(scale(el), 0, "with no newer event it was the real finish: full, faded, then reset");
  assert.equal(el.dataset.loading, "false");
  assert.equal(el.getAttribute("aria-hidden"), "true");
  assert.equal(style.transition, "");
}));

test("each tab keeps its own progress and switching shows that tab's state", async () => withBrowser(async ({ component }) => {
  const { bar, el } = await mountBar(component);
  bar.setActiveTab("a");
  component.bus.navigate("a", "https://a.example/");
  native(component, "a", 0.6);
  native(component, "b", 0.9);
  assert.equal(scale(el), 0.6, "another tab's events do not touch the bar");

  bar.setActiveTab("b");
  assert.equal(scale(el), 0.9, "tab b is loading at its own value");
  finished(component, "b");
  finished(component, "a");
  bar.setActiveTab("a");
  assert.equal(el.dataset.loading, "false", "a background tab that finished shows no bar");
  assert.equal(scale(el), 0);

  component.bus.navigate("a", "https://a.example/next");
  native(component, "a", 0.4);
  bar.setActiveTab("c");
  assert.equal(el.dataset.loading, "false", "an idle tab shows no bar");
  bar.setActiveTab("a");
  assert.equal(el.dataset.loading, "true");
  assert.equal(scale(el), 0.4);
}));
