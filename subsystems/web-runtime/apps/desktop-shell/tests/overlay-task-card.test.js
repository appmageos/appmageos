// The progress card of a background job: it ends when the job ends, also when the person cancelled it.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

function element(host) {
  const parts = {};
  return { dataset: {}, style: {}, classList: { toggle() {} }, set innerHTML(value) {}, remove() { host.cards = host.cards.filter(card => card !== this); },
    querySelector(name) { return parts[name] ||= { style: {}, dataset: {}, classList: { toggle() {} } }; }, parts };
}

function overlay() {
  globalThis.CSS ||= { escape: String };
  const host = { cards: [], querySelector: (name) => host.cards.find(card => name.includes(`"${card.dataset.taskId}"`)) || null, appendChild: (card) => host.cards.push(card) };
  const shown = Object.create(OsSystemOverlay.prototype), later = [];
  Object.assign(shown, { statusHost: host, el: () => element(host), t: (text) => text, _deferOverlay: (run, ms) => { later.push({ run, ms }); } });
  return { shown, host, later };
}

const job = (status, extra = {}) => ({ id: "copy-1", status, title: "Copying \"a\"", message: "Copying", progress: 45, ...extra });

test("a cancelled copy's card says so, stops turning and goes away by itself", () => {
  const { shown, host, later } = overlay();
  shown.showTaskStatus(job("running"));
  assert.match(host.cards[0].parts[".os-task-status-icon i"].className, /spin/u);
  shown.showTaskStatus(job("cancelled", { message: "Cancelled. 0 of 1 items were copied." }));
  assert.equal(host.cards[0].parts[".os-task-status-desc"].textContent, "Cancelled. 0 of 1 items were copied.");
  assert.doesNotMatch(host.cards[0].parts[".os-task-status-icon i"].className, /spin/u);
  assert.equal(later.length, 1);
  later[0].run();
  assert.equal(host.cards.length, 0);
  shown.showTaskStatus(job("cancelled"));
  assert.equal(host.cards.length, 0, "a repeated report brings no card back");
});

test("a job cancelled before it had a card shows none; a failed one stays", () => {
  const { shown, host, later } = overlay();
  shown.showTaskStatus(job("cancelled"));
  assert.equal(host.cards.length, 0);
  shown.showTaskStatus(job("failed", { id: "copy-2" }));
  assert.equal(host.cards.length, 1);
  assert.equal(later.length, 0);
});

test("the pop-up about a failed job takes the place of its card; one that is not shown leaves the card", () => {
  const { shown, host } = overlay();
  globalThis.localStorage ||= { getItem: () => null };
  shown.showTaskStatus(job("failed"));
  Object.assign(shown, { dismissNotificationToast() {}, notificationToastHost: { appendChild() {}, prepend() {}, querySelectorAll: () => [], children: [] } });
  shown.showNotificationToast({ id: 1, data: { taskId: "copy-1" }, toast: false });
  assert.equal(host.cards.length, 1);
  try { shown.showNotificationToast({ id: 2, data: { taskId: "copy-1" }, focus: { held: false } }); } catch { /* the pop-up itself is not drawn here */ }
  assert.equal(host.cards.length, 0);
});

test("a Box program that doesn't open says why in the person's language", () => {
  const { shown, host } = overlay();
  shown.t = (text) => `<${text}>`;
  shown.el = () => { const card = element(host); card.parts[".spinner"] = { remove() {} }; return card; };
  shown.showLifecycleStatus({ id: "launch-1", name: "Editor", state: "failed", error: "Stop the Box." });
  assert.equal(host.cards[0].parts.span.textContent, "Editor · <Stop the Box.>");
});
