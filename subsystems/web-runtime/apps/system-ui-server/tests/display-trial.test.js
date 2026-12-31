// A display change of the Assistant shows at once and stays only when the person keeps it on the screen: nobody may be
// left with a picture they cannot read. Changes made by hand have their own question (Settings) or the keys (Super+P).
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import OSConfigurationRpc from "../src/server/rpc/OSConfigurationRpc.js.transpiled.mjs";
import { MonitorPicture } from "../src/server/helpers/monitor-picture.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { asCaller, writer } from "../src/server/helpers/whose-words.js";

const screen = (name, more = {}) => ({ name, description: `Maker ${name}`, enabled: true, currentMode: "1920x1080", currentRefresh: 60, position: "0,0", scale: 1, transform: "normal",
  modes: [{ mode: "1920x1080", refresh: 60 }, { mode: "1280x720", refresh: 60 }], ...more });
const user = { uid: 1000, username: "ann" };

/** The real settings service on a folder of its own; saving changes the pretend screens. */
async function desk(t, { keepMs = 60_000, dir = null } = {}) {
  if (!dir) {
    dir = await mkdtemp(path.join(os.tmpdir(), "display-trial-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const live = [screen("eDP-1"), screen("HDMI-A-1", { position: "1920,0" })];
  const asked = [], remembered = [];
  const service = new OSConfigurationService({ io: { emit: (event, data) => { if (event === "display-trial:ask") asked.push(data.requestId); } }, getService: async () => null },
    { systemConfigDir: path.join(dir, "none"), displayTrial: { keepMs, graceMs: 0 } });
  const state = { live };
  Object.assign(service, {
    identity: { requireCurrentUser: () => user }, getCurrentUserConfigDir: () => dir, chownToUser() {}, watchSettingsFile() {}, findHelpersByBinding: () => [],
    getDisplays: async () => structuredClone(state.live), rememberSignInScale: async () => { state.signIn = true; },
    helpers: { Display: { lidHides: () => state.lid === true, displaysChanged: async () => ({ changed: false }), rememberLayout: async (_user, displays, layout) => { remembered.push([displays.map((d) => d.name), layout]); } } },
    announceSettings() {},
    applySettings: async (_name, settings) => {
      state.live = state.live.map((d) => {
        const m = settings.monitors?.find((o) => o.name === d.name);
        if (!m) return d;
        const [currentMode, rate] = String(m.mode).split("@");
        return { ...d, enabled: m.enabled !== false, currentMode, currentRefresh: Number(rate), position: m.position, scale: m.scale };
      });
      return { outcome: {}, finished: Promise.resolve({}) };
    },
  });
  const modes = () => state.live.map((d) => (d.enabled ? d.currentMode : "off"));
  const saved = async () => (await service.getSettings("display", user)).monitors;
  return { dir, saved, service, asked, remembered, state, modes, byAssistant: (change) => runAsAgent(() => service.setMonitor(change)) };
}
const asleep = (d) => { d.state.live = d.state.live.map((s) => ({ ...s, enabled: false, position: "0,0", scale: 1 })); };
const there = (d) => access(path.join(d.dir, "display-trial.json")).then(() => true, () => false);
const small = { monitor: "HDMI-A-1", resolution: "1280x720" };

test("without an answer it goes back by itself, and the Assistant was told that it may", async (t) => {
  const d = await desk(t, { keepMs: 40 });
  const result = await d.byAssistant(small);
  assert.equal(result.ok, true);
  assert.match(result.askedPerson.note, /not kept yet/u);
  assert.deepEqual(d.modes(), ["1920x1080", "1280x720"], "shown at once");
  assert.equal((await d.service.getSettings("display", user)).monitors.length, 2);
  for (let i = 0; i < 100 && d.modes()[1] !== "1920x1080"; i++) await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual(d.modes(), ["1920x1080", "1920x1080"], "nobody has to see the question");
  assert.equal(d.service.displayTrial.open, null);
  assert.equal(d.asked.length, 1, "going back asks nothing");
});

test("a yes keeps it; only one surface shows the question, and an old one answers nothing", async (t) => {
  const d = await desk(t);
  await d.byAssistant(small);
  const [id] = d.asked;
  assert.equal(d.service.displayTrial.claim(id).claimed, true);
  assert.equal(d.service.displayTrial.claim(id).claimed, false);
  assert.deepEqual(await d.service.answerDisplayQuestion({ requestId: id, keep: true }), { ok: true, kept: true });
  assert.equal(d.state.signIn, true);
  assert.equal((await d.service.answerDisplayQuestion({ requestId: id, keep: false })).code, "NOT_FOUND");
  assert.deepEqual(d.modes(), ["1920x1080", "1280x720"]);
});

test("several changes are one question, and all of them go back", async (t) => {
  const d = await desk(t);
  await d.byAssistant(small);
  await d.byAssistant({ monitor: "eDP-1", on: false });
  assert.deepEqual(d.modes(), ["off", "1280x720"]);
  assert.equal((await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: true })).code, "NOT_FOUND", "a yes to the first is not one to the second");
  assert.deepEqual(await d.service.answerDisplayQuestion({ requestId: d.asked[1], keep: false }), { ok: true, kept: false });
  assert.deepEqual(d.modes(), ["1920x1080", "1920x1080"]);
});

test("a person's own change is not asked about here, and takes the place of an open question", async (t) => {
  const d = await desk(t);
  await d.service.setMonitor(small);
  assert.deepEqual([d.asked.length, d.service.displayTrial.open], [0, null]);
  await d.byAssistant({ monitor: "HDMI-A-1", resolution: "1920x1080" });
  assert.equal(d.asked.length, 1);
  await d.service.setMonitor({ monitor: "HDMI-A-1", on: false });
  assert.equal(d.service.displayTrial.open, null);
  assert.deepEqual(d.modes(), ["1920x1080", "off"]);
});

test("the scale setting asks too; settings that move no picture do not", async (t) => {
  const d = await desk(t);
  await runAsAgent(() => d.service.updateSettingsStrict("display", (now) => ({ ...now, worldClocks: ["UTC"] }), user));
  assert.equal(d.asked.length, 0);
  const result = await runAsAgent(() => d.service.setSetting("display", "scale", 1.5, user));
  assert.equal(result.askedPerson?.seconds, 60);
  await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
  assert.deepEqual(d.state.live.map((s) => s.scale), [1, 1]);
});

test("a monitor unplugged meanwhile: the ones left stay as they are, and the earlier set remembers what it had", async (t) => {
  const d = await desk(t);
  await d.byAssistant(small);
  d.state.live = d.state.live.slice(0, 1);
  await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
  assert.deepEqual(d.modes(), ["1920x1080"]);
  const [names, layout] = d.remembered.at(-1);
  assert.deepEqual([names, layout.monitors.map((m) => m.mode)], [["eDP-1", "HDMI-A-1"], ["1920x1080@60", "1920x1080@60"]]);
});

test("a monitor made too dark to read goes back; other brightness is not asked about", async (t) => {
  const d = await desk(t);
  let percent = 60;
  const root1 = { run: async ([, json]) => { percent = JSON.parse(json).percent ?? percent; return { supported: true, percent }; } };
  d.service.appServer.getService = async (name) => (name === "Root1ClientService" ? root1 : { call: async () => ({ outputs: {} }) });
  d.service.monitorPicture = new MonitorPicture(d.service, { drm: "/nonexistent" });
  const set = (brightness) => d.service.setMonitorPicture({ monitor: "HDMI-A-1", brightness });
  assert.equal((await runAsAgent(() => set(30))).askedPerson, undefined);
  assert.equal((await runAsAgent(() => set(0))).askedPerson.seconds, 60);
  await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
  assert.equal(percent, 30);
  await runAsAgent(() => set(0));
  await set(5);
  assert.equal(d.service.displayTrial.open, null, "set by hand: the person sees it");
});

test("the Assistant cannot answer for the person", async () => {
  const rpc = Object.create(OSConfigurationRpc.prototype);
  rpc.appServer = { getService: async () => assert.fail("asked nobody") };
  await assert.rejects(runAsAgent(() => rpc.answerDisplayQuestion({ requestId: "x", keep: true })), { code: "HUMAN_ONLY" });
});

test("the Assistant's own os-cfg is asked about like its tools", async (t) => {
  const d = await desk(t);
  const result = await asCaller("assistant", () => d.service.setMonitor(small));
  assert.equal(d.asked.length, 1);
  assert.ok(result.askedPerson);
});

test("displays that are asleep: nothing is changed, and nothing goes back to all off", async (t) => {
  const d = await desk(t);
  await d.service.setMonitor({ monitor: "HDMI-A-1", scale: 1.5 });
  const before = await d.saved();
  asleep(d);
  assert.equal((await d.byAssistant({ monitor: "HDMI-A-1", on: true })).code, "DISPLAYS_ASLEEP");
  assert.deepEqual([await d.saved(), d.asked.length], [before, 0]);
  // Asleep only after the change: the saved arrangement comes back, not what they read as now.
  d.state.live = d.state.live.map((s) => ({ ...s, enabled: true }));
  await d.byAssistant(small);
  asleep(d);
  await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
  assert.deepEqual(await d.saved(), before);
});

test("under a closed lid the own screen stays on in the settings", async (t) => {
  for (const known of [true, false]) {
    const d = await desk(t);
    if (known) await d.service.setMonitor({ monitor: "HDMI-A-1", scale: 1.5 });
    Object.assign(d.state, { lid: true, live: d.state.live.map((s) => (s.name === "eDP-1" ? { ...s, enabled: false } : s)) });
    await d.byAssistant(small);
    await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
    assert.deepEqual((await d.saved()).map((m) => [m.name, m.enabled, m.mode.split("@")[0]]), [["eDP-1", true, "1920x1080"], ["HDMI-A-1", true, "1920x1080"]], `arrangement saved before: ${known}`);
  }
});

test("a server that ends puts it back; one that is gone leaves a note for the next", async (t) => {
  const ends = await desk(t);
  await ends.byAssistant(small);
  assert.equal(await there(ends), true);
  await ends.service.onServerStop();
  assert.deepEqual([ends.modes()[1], await there(ends), ends.service.displayTrial.open], ["1920x1080", false, null]);

  const gone = await desk(t);
  await gone.byAssistant(small);
  clearTimeout(gone.service.displayTrial.open.timer);
  const next = await desk(t, { dir: gone.dir });
  next.state.live = structuredClone(gone.state.live);
  asleep(next);
  await next.service.displaysChanged(user);
  assert.equal(await there(next), true, "asleep: the next time");
  next.state.live = structuredClone(gone.state.live);
  await next.service.displaysChanged(user);
  assert.deepEqual([next.modes()[1], (await next.saved())[1].mode, await there(next)], ["1920x1080", "1920x1080@60", false]);

  const kept = await desk(t);
  await kept.byAssistant(small);
  await kept.service.answerDisplayQuestion({ requestId: kept.asked[0], keep: true });
  assert.equal(await there(kept), false);
});

/** What a crashed server leaves: the change shown and saved, the note, and no countdown any more. */
async function crashed(t) {
  const gone = await desk(t);
  await gone.byAssistant(small);
  clearTimeout(gone.service.displayTrial.open.timer);
  const next = await desk(t, { dir: gone.dir });
  next.state.live = structuredClone(gone.state.live);
  return next;
}

test("a server that starts again looks for the note itself: the desktop ran on and tells nothing", async (t) => {
  const d = await crashed(t);
  asleep(d);
  let looked = 0;
  const { getDisplays } = d.service;
  d.service.getDisplays = async () => {
    looked++;
    if (looked === 1) throw new Error("not yet");
    if (looked === 3) d.state.live = d.state.live.map((s) => ({ ...s, enabled: true, currentMode: s.name === "eDP-1" ? "1920x1080" : "1280x720" }));
    return getDisplays();
  };
  await d.service.displayTrial.start(user, { everyMs: 1 });
  assert.deepEqual([d.modes()[1], await there(d), d.asked.length], ["1920x1080", false, 0]);
  const fresh = await desk(t);
  await fresh.service.displayTrial.start(user, { everyMs: 60_000 });
  assert.equal(fresh.service.displayTrial.left, null, "no note: looked once");
});

test("the server's start looks for the note", async (t) => {
  const d = await crashed(t);
  Object.assign(d.service, { loadHelpers: async () => {}, contextManager: { get: () => user }, applyChangedDefaults: async () => {} });
  d.service.appServer.getService = async (name) => (name === "OSIdentityService" ? { requireCurrentUser: () => user } : null);
  await d.service.initialize();
  for (let i = 0; i < 100 && await there(d); i++) await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual([d.modes()[1], await there(d)], ["1920x1080", false]);
});

test("a new change while an older one still waits to go back: both go back", async (t) => {
  const d = await crashed(t);
  await d.byAssistant({ monitor: "HDMI-A-1", scale: 1.5 });
  await d.service.answerDisplayQuestion({ requestId: d.asked[0], keep: false });
  assert.deepEqual([d.modes()[1], d.state.live[1].scale, await there(d)], ["1920x1080", 1, false]);
});

/** Holds the second change in the middle of its save, answers the first question, and lets it go on. */
async function answeredMeanwhile(t, keep, second = (d, change) => d.byAssistant(change)) {
  const d = await desk(t);
  await d.byAssistant(small);
  const shown = d.service.applySettings;
  let reached, letGo;
  const inside = new Promise((r) => { reached = r; }), gate = new Promise((r) => { letGo = r; });
  d.service.applySettings = async (...args) => { d.service.applySettings = shown; reached(); await gate; return shown(...args); };
  const change = second(d, { monitor: "HDMI-A-1", scale: 1.5 });
  await inside;
  const answer = d.service.displayTrial.answer(d.asked[0], keep);
  await new Promise((r) => { setTimeout(r, 20); });
  letGo();
  await change;
  return { d, answer: await answer };
}

test("the first question runs out while a second change is saved: the second is asked about, and all of it goes back", async (t) => {
  const { d, answer } = await answeredMeanwhile(t, false);
  assert.equal(answer.code, "SUPERSEDED");
  assert.deepEqual([d.asked.length, d.state.live[1].scale, await there(d)], [2, 1.5, true]);
  await d.service.answerDisplayQuestion({ requestId: d.asked[1], keep: false });
  assert.deepEqual([d.modes()[1], d.state.live[1].scale, await there(d)], ["1920x1080", 1, false]);
});

test("a yes to the first while the second is saved: only the second goes back", async (t) => {
  const { d } = await answeredMeanwhile(t, true);
  assert.equal(await there(d), true, "the second is noted too");
  await d.service.answerDisplayQuestion({ requestId: d.asked[1], keep: false });
  assert.deepEqual([d.modes()[1], d.state.live[1].scale], ["1280x720", 1]);
});

test("the person's own change in that moment stays", async (t) => {
  const { d, answer } = await answeredMeanwhile(t, false, (desk, change) => desk.service.setMonitor(change));
  assert.equal(answer.code, "SUPERSEDED");
  assert.deepEqual([d.modes()[1], d.state.live[1].scale, await there(d), d.asked.length], ["1280x720", 1.5, false, 1]);
});

test("going back is in nobody's name, and neither step is offered for Undo", async (t) => {
  const d = await desk(t, { keepMs: 40 });
  const names = [], strips = [];
  const { io } = d.service.appServer, { emit } = io, save = d.service.applySettings;
  io.emit = (event, data) => { if (event === "assistant:settings-change") strips.push(data); return emit(event, data); };
  d.service.applySettings = async (...args) => { names.push(writer()); return save(...args); };
  await d.byAssistant({ ...small, main: true });
  for (let i = 0; i < 100 && await there(d); i++) await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual([names, strips], [["assistant", "person"], []], "an Undo would bring the unkept picture back");
});

test("a save that fails after it was shown is taken back from the screen and asks nothing", async (t) => {
  const d = await desk(t);
  const taken = [];
  d.service.findHelpersByBinding = () => [{ beforeSettingsSaved: async () => { throw new Error("no"); }, settingsNotSaved: async () => { taken.push(1); } }];
  await assert.rejects(d.byAssistant(small), /no/u);
  assert.deepEqual([taken.length, d.asked.length, await there(d)], [1, 0, false]);
});

test("saved but not shown as wanted: the Assistant still learns of the question", async (t) => {
  const d = await desk(t);
  d.service.applySettings = async () => ({ outcome: {}, finished: Promise.resolve({}) });
  const result = await d.byAssistant(small);
  assert.deepEqual([result.ok, result.code, Boolean(result.askedPerson)], [false, "NOT_APPLIED", true]);
});

test("a monitor that does not tell its brightness is not made dark by the Assistant", async (t) => {
  const d = await desk(t);
  const set = [];
  const root1 = { run: async ([, json]) => { const { percent } = JSON.parse(json); if (percent !== undefined) set.push(percent); return { supported: true, percent }; } };
  d.service.appServer.getService = async (name) => (name === "Root1ClientService" ? root1 : { call: async () => ({ outputs: {} }) });
  d.service.monitorPicture = new MonitorPicture(d.service, { drm: "/nonexistent" });
  const result = await runAsAgent(() => d.service.setMonitorPicture({ monitor: "HDMI-A-1", brightness: 0 }));
  assert.deepEqual([result.ok, set], [false, []]);
});

test("a change that does not come into force goes back at once: no question, no note, and the save says why", async (t) => {
  const d = await desk(t);
  const show = d.service.applySettings;
  let first = true;
  d.service.applySettings = async (...args) => {
    if (!first) return show(...args);
    first = false;
    const outcome = { reason: "DISPLAY_NOT_CHANGED", cause: new Error("wlr-randr") };
    return { outcome, finished: Promise.resolve(outcome) };
  };
  const before = await d.saved();
  await assert.rejects(d.byAssistant(small), (error) => error.code === "SETTINGS_NOT_APPLIED" && error.details.reason === "DISPLAY_NOT_CHANGED" && error.details.saved === false);
  assert.deepEqual([d.asked, d.service.displayTrial.open, await there(d), await d.saved()], [[], null, false, before]);
  assert.deepEqual(d.modes(), ["1920x1080", "1920x1080"]);
});
