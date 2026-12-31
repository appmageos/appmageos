// Only explicit Memory saver enables timed discard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { recentTabIds, idleDiscardCandidates, idleThresholdMs, BrowserTabLifecycle } from "../src/client/BrowserTabLifecycle.js";
import BrowserControllerService from "../src/server/services/BrowserControllerService.js";
import { OsBrowserSettingsStore } from "../src/client/OsBrowserSettingsStore.js";
import { withBrowser } from "./helpers/browser-component-fixture.js";

const MIN = 60_000;
const now = 100 * MIN;
const tab = (id, minutesHidden, extra = {}) => ({ id, lastActivatedAt: now - minutesHidden * MIN, hiddenSince: now - minutesHidden * MIN, ...extra });

test("only hidden, unprotected tabs idle past the threshold are picked, longest-hidden first", () => {
  const tabs = [
    tab("active", 60), tab("recent2", 4), tab("recent", 3), tab("old", 30), tab("older", 50),
    tab("pinned", 60, { pinned: true }), tab("kept", 60, { keepActive: true }),
    tab("gone", 60, { discarded: true }), tab("asked", 60, { discardRequested: true }),
    tab("audible", 60, { mediaPlaying: true })
  ];
  const ids = idleDiscardCandidates(tabs, {
    activeTabId: "active", now, idleMs: 10 * MIN, isProtected: t => Boolean(t.mediaPlaying)
  });
  assert.deepEqual(ids, ["older", "old"]);
});

test("Memory saver requires explicit consent even for a legacy saved interval", async () => {
  assert.equal(OsBrowserSettingsStore.DEFAULTS.memorySaver, false);
  assert.equal(idleThresholdMs(undefined), 0);
  assert.equal(idleThresholdMs(0), 0);
  assert.equal(idleThresholdMs(10), 10 * MIN);
  await withBrowser(async ({ component }) => {
    component._getBrowserSettings = () => ({ discardIdleMinutes: 10 });
    assert.equal(component.tabLifecycle.getIdleMinutes(), 0);
    component._getBrowserSettings = () => ({ memorySaver: true, discardIdleMinutes: 30 });
    assert.equal(component.tabLifecycle.getIdleMinutes(), 30);
  });
});

test("timed discard spares the three recent tabs and respects the chosen interval", () => {
  const asked = [];
  const tabs = [tab("active", 1), tab("b", 12), tab("c", 15), tab("d", 19),
    { id: "bg", lastActivatedAt: now - 21 * MIN }];
  let minutes = 0;
  const lifecycle = new BrowserTabLifecycle({
    getTabs: () => tabs, getActiveTabId: () => "active", isProtected: () => false,
    requestDiscard: (id, reason) => asked.push([id, reason]), getIdleMinutes: () => minutes, now: () => now
  });
  assert.deepEqual(lifecycle.tick(), []);
  minutes = 20;
  lifecycle.tick();
  assert.deepEqual(asked, [["bg", "idle"]]);
  minutes = 10;
  assert.deepEqual(lifecycle.tick(), ["bg", "d"]);
});

test("pressure needs direct evidence and selects one eligible LRU across windows", async () => {
  const io = new EventEmitter(), local = new EventEmitter();
  const service = new BrowserControllerService({ io, getEventManager: () => ({ local }) });
  service.verifyWindow = async id => ({ owner: id });
  const heard = [];
  for (const id of ["a", "b"]) {
    const socket = new EventEmitter(); socket.id = id; socket.data = { userId: "unix:1000", appId: "os-core" };
    socket.on("memory-pressure:state", () => heard.push("broadcast"));
    socket.on("memory-pressure:discard", ({tabId}) => heard.push([id, tabId]));
    io.emit("connection", socket);
    socket.emit("browser-controller:register", { windowInstanceId: id, tabs: [
      tab("active", 1, { active: true }), tab("two", 2), tab("three", 3),
      tab("pinned", 60, {pinned:true}), tab("busy", 55, {protectedFromDiscard:true}),
      tab("old", id === "a" ? 25 : 40)
    ] });
  }
  await new Promise(resolve => setImmediate(resolve));
  const pressure = { level: "reclaim", timestamp: now };
  assert.equal(service.handleMemoryPressure(pressure), false);
  assert.equal(service.handleMemoryPressure({ ...pressure, availableRatio: 0.23 }), false);
  assert.equal(service.handleMemoryPressure({ ...pressure, availableRatio: 0.15, zram: { present: true, fill: 0.3 } }), false);
  assert.equal(service.handleMemoryPressure({ ...pressure, psi: {some:{avg10:3}} }), true);
  assert.deepEqual(heard, [["b","old"]]);
  service.clients.get("b").tabs.at(-1).retryDiscardAfter = now + MIN;
  assert.equal(service.handleMemoryPressure({ ...pressure, timestamp: now + 6000, availableRatio: 0.07 }), true);
  assert.deepEqual(heard.at(-1), ["a", "old"]);
  assert.equal(service.handleMemoryPressure({ ...pressure, timestamp: now + 7000, availableRatio: 0.07 }), false);
  for (const client of service.clients.values()) client.tabs.pop();
  assert.equal(service.handleMemoryPressure({ ...pressure, timestamp: now + MIN, availableRatio: 0.07 }), false);
  await service.destroy();
});

test("a stale pressure request cannot evict a newly recent or pinned tab", async () => {
  await withBrowser(async ({ component }) => {
    component.newTab({ url: "https://mail.example/" });
    const bg = component.newTab({ url: "https://news.example/", active: false });
    assert.equal(component._requestDiscard(bg.id, "memory-pressure"), false);
    bg.pinned = true;
    assert.equal(component._isTabProtected(bg), true);
  });
});

test("a discard is only a request until the native side confirms it, and keeps the tab's identity", async () => {
  await withBrowser(async ({ component, owner, posted }) => {
    component.newTab({ url: "https://mail.example/inbox" });
    const bg = component.newTab({ url: "https://news.example/", active: false });
    bg.lastActivatedAt = 1;
    component.newTab({ active: false });
    component.newTab({ active: false });
    bg.title = "News"; bg.favicon = "data:news";
    assert.equal(component._requestDiscard(bg.id, "idle"), true);
    const request = posted.findLast(p => p.action === "discard_tab");
    assert.deepEqual([request.tabId, request.reason], [bg.id, "idle"]);
    assert.equal(bg.discarded, false, "not marked discarded before the native side agrees");

    // Native refuses (unsaved input): the tab stays live and waits another full period.
    for (const l of owner.listeners.get("tab:discard-skipped") || []) l({ detail: { tabId: bg.id, reason: "unsaved-input" } });
    assert.equal(bg.discarded, false); assert.equal(bg.discardRequested, false);

    component._requestDiscard(bg.id, "idle");
    // Terminating the page emits an empty title first; the kept identity wins.
    bg.title = ""; bg.url = "about:blank";
    for (const l of owner.listeners.get("tab:discarded") || []) l({ detail: { tabId: bg.id, reason: "idle", scrollX: 0, scrollY: 900 } });
    assert.equal(bg.discarded, true);
    assert.deepEqual([bg.title, bg.url, bg.favicon], ["News", "https://news.example/", "data:news"]);
    assert.deepEqual(bg.restoreScroll, { x: 0, y: 900 });

    // Selecting it reloads the same URL natively, then restores the scroll position.
    component.selectTab(bg.id);
    const reopen = posted.findLast(p => p.action === "new_tab");
    assert.deepEqual([reopen.tabId, reopen.url, reopen.active], [bg.id, "https://news.example/", true]);
    for (const l of owner.listeners.get("tab:loading") || []) l({ detail: { tabId: bg.id, isLoading: false } });
    assert.match(posted.findLast(p => p.action === "evaluate_js").script, /window\.scrollTo\(0, 900\)/);
  });
});

test("the native side refuses audible, capturing, active and unsaved tabs and pauses silent media", async () => {
  const native = await readFile(new URL("../../../shell/src/tab_lifecycle.rs", import.meta.url), "utf8");
  const browser = await readFile(new URL("../../../shell/src/browser.rs", import.meta.url), "utf8");
  assert.match(native, /Some\("audible"\)/); assert.match(native, /Some\("capturing"\)/);
  assert.match(browser, /probe\.dirty\.then_some\("unsaved-input"\)/);
  assert.match(browser, /crate::tab_lifecycle::TAB_LIFECYCLE_SCRIPT/);
  assert.match(browser, /apply_settings\(&settings, crate::view_profile::Profile::Tab\)/);
  const profiles = await readFile(new URL("../../../shell/src/view_profile.rs", import.meta.url), "utf8");
  assert.match(profiles, /Profile::Tab => \{[\s\S]*?enable_hidden_page_features\(settings\)/);
  // A language change must not drop the Browser's other page scripts.
  assert.doesNotMatch(browser, /cm\.remove_all_scripts\(\)/);
});

test("zero, absent and tied timestamps reserve exactly three recent slots", () => {
  const tabs = ["a","b","c","d","e"].map(id => ({ id, lastActivatedAt: 0 }));
  delete tabs[1].lastActivatedAt;
  assert.deepEqual([...recentTabIds(tabs, "e")], ["e", "a", "b"]);
  tabs[3].lastActivatedAt = 100;
  assert.deepEqual([...recentTabIds(tabs, "e")], ["e", "d", "a"]);
  assert.equal(recentTabIds(tabs, null).size, 3);
});

test("isolated frame reports a trusted edit without the content", async () => {
  const source = await readFile(new URL("../../../shell/src/tab_lifecycle.rs", import.meta.url), "utf8");
  const script = source.split('const TAB_LIFECYCLE_SCRIPT: &str = r#"')[1].split('"#;')[0];
  const events = {}, messages = [], typed = [];
  const doc = { addEventListener: (type, fn) => { events[type] = fn; } };
  const win = { top: { get document() { throw new Error("cross-origin"); } },
    addEventListener: doc.addEventListener,
    webkit: { messageHandlers: { retain_tab: { postMessage: msg => messages.push(msg) }, tab_edited: { postMessage: msg => typed.push(msg) } } } };
  Function("window", "document", script)(win, doc);
  const target = { value: "private" };
  events.input({ target, isTrusted: false });
  assert.deepEqual(messages, []);
  events.input({ target, isTrusted: true });
  assert.deepEqual(messages, [true]);
  events.pageshow({ persisted: true });
  assert.deepEqual(messages, [true, true]);
  events.input({ target: { value: "more" }, isTrusted: true });
  assert.deepEqual(typed, [true, true], "one word per document, and again when the person comes back to it");
});

test("native probe protects unsent searches and WebRTC but permits untouched embeds", async () => {
  const source = await readFile(new URL("../../../shell/src/tab_lifecycle.rs", import.meta.url), "utf8");
  const script = name => source.split('const ' + name + ': &str = r#"')[1]?.split('"#;')[0];
  const doc = new EventTarget();
  const win = { document: doc, frames: [], scrollX: 3, scrollY: 8, __appmageEdited: [] };
  const probe = () => JSON.parse(Function("window", "return " + script("DISCARD_PROBE_SCRIPT"))(win));
  assert.equal(probe().dirty, false);
  const input = { isConnected: true, tagName: "INPUT", type: "search", value: "draft", defaultValue: "" };
  win.__appmageEdited.push(new WeakRef(input));
  assert.equal(probe().dirty, true);
  win.__appmageEdited.length = 0;
  win.frames.push({ get document() { throw new Error("cross-origin"); } });
  assert.equal(probe().dirty, false);
  win.frames.length = 0;
  win.top = win;
  win.addEventListener = () => {};
  win.RTCPeerConnection = class Peer extends EventTarget { connectionState = "new"; };
  Function("window", "document", script("TAB_LIFECYCLE_SCRIPT"))(win, doc);
  Function("window", "document", "Event", script("RTC_GUARD_SCRIPT"))(win, doc, Event);
  assert.equal(probe().dirty, false);
  win.__appmageEdited.push(new WeakRef(input));
  doc.dispatchEvent(new Event("submit", { cancelable: true }));
  assert.equal(probe().dirty, true, "a submit event does not prove a successful save");
  win.__appmageEdited.length = 0;
  const peer = new win.RTCPeerConnection();
  assert.ok(peer instanceof win.RTCPeerConnection);
  assert.equal(probe().dirty, false, "feature detection should not pin a tab");
  peer.connectionState = "connected";
  peer.dispatchEvent(new Event("connectionstatechange"));
  assert.equal(probe().dirty, true);
});
