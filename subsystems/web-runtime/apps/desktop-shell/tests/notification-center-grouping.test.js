// The notification centre groups notifications by app when the theme asks for it
// (ux.notifications.group = "app"), and lists them flat otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { OsNotificationCenter } from "../src/client/components/overlays/OsNotificationCenter.js";

function render(group, own) {
  const prevDoc = globalThis.document;
  globalThis.document = { documentElement: { dataset: group ? { ncGroup: group } : {} } };
  try {
    const cards = { innerHTML: "", querySelectorAll: () => [] };
    const root = { querySelector: (sel) => (sel === ".notif-cards-container" ? cards : null) };
    const nc = Object.create(OsNotificationCenter.prototype);
    Object.assign(nc, { root, releaseCommandBindings() {}, t: (s) => s, escapeHtml: (s) => String(s), groupByAppSetting: own });
    nc.notifications = [
      { id: "1", title: "New mail", appName: "Mail" },
      { id: "2", title: "Call missed", appName: "Phone" },
      { id: "3", title: "Older mail", appName: "Mail" },
    ];
    nc.updateNotificationCards(root);
    return cards.innerHTML;
  } finally { globalThis.document = prevDoc; }
}

test("grouped by app: one heading per app, the app with the newest notification first", () => {
  const html = render("app");
  const titles = [...html.matchAll(/data-group-toggle="([^"]+)"/gu)].map((m) => m[1]);
  assert.deepEqual(titles, ["Mail", "Phone"]);
  const mail = html.slice(html.indexOf('data-app="Mail"'), html.indexOf('data-app="Phone"'));
  assert.ok(mail.indexOf("New mail") < mail.indexOf("Older mail") && mail.includes("Older mail"), "both mail cards in the Mail group, newest first");
});

test("no grouping: the same cards in one flat list", () => {
  const html = render(null);
  assert.doesNotMatch(html, /notif-group/u);
  assert.equal((html.match(/class="notif-card"/gu) || []).length, 3);
});

test("the person's Settings choice wins over the theme's", () => {
  assert.doesNotMatch(render("app", "off"), /notif-group/u, "off: flat even when the theme groups");
  assert.match(render(null, "on"), /class="notif-group /u, "on: grouped even when the theme doesn't");
  assert.match(render("app", "theme"), /class="notif-group /u, "theme: follows the theme");
});

test("each group shows a count, folds, and clears only its own app's notifications", async () => {
  const html = render("app");
  assert.match(html, /data-group-toggle="Mail" aria-expanded="true"[^]*?notif-group-count">2</u);
  assert.match(html, /data-group-clear="Mail"/u);
  // Folded: the heading stays, its cards go.
  const prevDoc = globalThis.document;
  globalThis.document = { documentElement: { dataset: { ncGroup: "app" } } };
  try {
    const cards = { innerHTML: "", querySelectorAll: () => [] };
    const root = { querySelector: (sel) => (sel === ".notif-cards-container" ? cards : null) };
    const calls = [];
    let list = [
      { id: "1", title: "New mail", appName: "Mail" },
      { id: "2", title: "Call", appName: "Phone", category: "incoming-call" },
      { id: "3", title: "Older mail", appName: "Mail" },
    ];
    const nc = Object.create(OsNotificationCenter.prototype);
    Object.assign(nc, { root, releaseCommandBindings() {}, t: (s) => s, escapeHtml: (s) => String(s), notifications: list,
      _collapsedGroups: new Set(["Mail"]),
      rpc: async (method, input) => {
        calls.push([method, input]);
        if (method === "NotificationRpc.dismiss") { list = list.filter((n) => n.id !== input.id); return { success: true }; }
        if (method === "NotificationRpc.list") return list;
      } });
    nc.updateNotificationCards(root);
    assert.match(cards.innerHTML, /data-group-toggle="Mail" aria-expanded="false"/u);
    assert.doesNotMatch(cards.innerHTML, /New mail/u, "folded group hides its cards");
    const result = await nc.clearGroup("Mail");
    assert.deepEqual(result.removedIds, ["1", "3"]);
    assert.deepEqual(calls.filter(([m]) => m === "NotificationRpc.dismiss").map(([, i]) => i.id), ["1", "3"], "only Mail, never the call");
    assert.deepEqual(nc.notifications.map((n) => n.id), ["2"]);
  } finally { globalThis.document = prevDoc; }
});

// A busy stack (four or more from one app) offers Summarize; the summary shows under
// the app's heading and retires when the stack changes.
test("Summarize appears for an app with four or more notifications and shows the summary", async () => {
  const cards = { innerHTML: "", querySelectorAll: () => [] };
  const root = { querySelector: (sel) => (sel === ".notif-cards-container" ? cards : null) };
  const nc = Object.create(OsNotificationCenter.prototype);
  Object.assign(nc, { root, releaseCommandBindings() {}, t: (s) => s, escapeHtml: (s) => String(s), groupByAppSetting: "on" });
  nc.notifications = [1, 2, 3, 4].map((i) => ({ id: `c${i}`, title: `Ann ${i}`, appName: "Chat" })).concat([{ id: "m1", title: "Mail", appName: "Mail" }]);
  nc.updateNotificationCards(root);
  assert.match(cards.innerHTML, /data-summarize="Chat"/u);
  assert.doesNotMatch(cards.innerHTML, /data-summarize="Mail"/u, "one mail is not a busy stack");
  const asked = [];
  nc.rpc = async (method, input) => { asked.push([method, input]); return { summary: "Ann wants lunch.", ai: true }; };
  await nc.summarizeApp("Chat", root);
  assert.deepEqual(asked, [["NotificationRpc.summarizeApp", { appName: "Chat" }]]);
  assert.match(cards.innerHTML, /class="notif-summary"[^]*Ann wants lunch\./u);
  nc.notifications.unshift({ id: "c5", title: "Ann 5", appName: "Chat" });
  nc.updateNotificationCards(root);
  assert.doesNotMatch(cards.innerHTML, /Ann wants lunch/u, "a new notification retires the summary");
  nc.groupByAppSetting = "off";
  nc.updateNotificationCards(root);
  assert.match(cards.innerHTML, /notif-summaries[^]*data-summarize="Chat"/u, "flat list: offered above the list");
});

// Opened on a busy stack, the centre asks once (after a short pause, debounced over a
// burst) for the one-line overview and shows it at the top; with summaries off it shows nothing.
function overviewCentre(reply) {
  const cards = { innerHTML: "", querySelectorAll: () => [] };
  const root = { querySelector: (sel) => (sel === ".notif-cards-container" ? cards : null) };
  const nc = Object.create(OsNotificationCenter.prototype);
  const asked = [];
  Object.assign(nc, { root, active: true, releaseCommandBindings() {}, t: (s) => s, escapeHtml: (s) => String(s), groupByAppSetting: "off",
    log: { warn() {} }, rpc: async (method) => { asked.push(method); return reply; } });
  nc.notifications = [1, 2, 3, 4].map((i) => ({ id: `c${i}`, title: `Priya ${i}`, appName: "Chat" }));
  return { nc, cards, asked };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the overview line is asked for lazily, once per burst, and shown at the top", async () => {
  const { nc, cards, asked } = overviewCentre({ summary: "4 messages from Priya about Saturday", ai: true });
  nc.scheduleOverview(5);
  nc.scheduleOverview(5);
  nc.scheduleOverview(5);
  assert.equal(asked.length, 0, "never on the spot");
  await wait(30);
  assert.deepEqual(asked, ["NotificationRpc.summarizeAll"], "one request for the burst");
  assert.match(cards.innerHTML, /^<div class="notif-summary notif-overview"[^]*4 messages from Priya about Saturday/u);
  nc.scheduleOverview(5);
  await wait(20);
  assert.equal(asked.length, 1, "same stack: no new request");
  nc.notifications.unshift({ id: "c5", title: "Priya 5", appName: "Chat" });
  nc.updateNotificationCards(nc.root);
  assert.doesNotMatch(cards.innerHTML, /notif-overview/u, "a changed stack retires the line");
  nc.active = false;
  nc.scheduleOverview(5);
  await wait(20);
  assert.equal(asked.length, 1, "closed: nothing asked");
});

test("summaries off or no model: no overview line and no Summarize button", async () => {
  const { nc, cards, asked } = overviewCentre({ summary: "Chat 4", ai: false, reason: "off" });
  await nc.loadOverview();
  assert.equal(asked.length, 1);
  assert.doesNotMatch(cards.innerHTML, /notif-overview/u);
  nc.aiSummaries = false;
  nc.groupByAppSetting = "on";
  nc.updateNotificationCards(nc.root);
  assert.doesNotMatch(cards.innerHTML, /data-summarize=/u, "turned off in Settings: not offered");
  const slow = overviewCentre({ summary: "Chat 4", ai: false, reason: "timeout" });
  await slow.nc.loadOverview();
  assert.match(slow.cards.innerHTML, /notif-overview[^]*Chat 4/u, "too slow: the counts per app");
});

test("a per-app summary not made by a model says why instead of repeating the count", async () => {
  const { nc, cards } = overviewCentre({ summary: "Chat 4", ai: false, reason: "no-model" });
  nc.groupByAppSetting = "on";
  await nc.summarizeApp("Chat", nc.root);
  assert.match(cards.innerHTML, /No background model is set up for summaries\./u);
});

test("the overview line does not push the cards away under the pointer: it comes when the pointer has left", async () => {
  const { nc, cards } = overviewCentre({ summary: "4 messages from Priya about Saturday", ai: true });
  let hovered = true, leave = null;
  Object.assign(cards, { matches: (selector) => selector === ":hover" && hovered, addEventListener: (type, run) => { assert.equal(type, "pointerleave"); leave = run; } });
  nc.updateNotificationCards(nc.root);
  await nc.loadOverview();
  assert.doesNotMatch(cards.innerHTML, /notif-overview/u, "nothing moves while the pointer is on the list");
  hovered = false;
  leave();
  assert.match(cards.innerHTML, /^<div class="notif-summary notif-overview"/u);
});
