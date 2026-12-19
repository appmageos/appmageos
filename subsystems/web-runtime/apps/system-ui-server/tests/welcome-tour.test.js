// The first-run welcome tour. Six steps on the "show me how" card, each pointing at a
// real panel or dock control; once per user (seen is the user's own state), resumed where a
// logout left it, never started by itself while someone is connected remotely; again on request
// (Settings > About, the Assistant); the last step's chips ask the Assistant a fixed question.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TOUR_STEPS, TOUR_CHIPS, TOUR_APP_ID, TOUR_VERSION, tourStepPayload, shouldAutoStart, startIndex, tourStatus, tourStepSkipped, shownIndex, TOUR_WAKE_PHRASE } from "../src/server/desktop/WelcomeTour.js";
import { showHowPayload } from "../src/server/helpers/assistant-actions.js";
import { readAppState } from "../src/server/helpers/app-state-store.js";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);

test("the tour: Spark's hello, then search, dock and tray, Quick Settings, the Assistant, the wake word, Settings and the App Center", () => {
  assert.ok(TOUR_STEPS.length <= 8, "short: under two minutes");
  assert.deepEqual(TOUR_STEPS.map((s) => s.id), ["hello", "launcher", "panel", "quicksettings", "assistant", "wakeword", "settings", "apps"]);
  assert.equal(TOUR_VERSION, 2, "a changed tour is shown once more");
  const byId = Object.fromEntries(TOUR_STEPS.map((s) => [s.id, s]));
  assert.deepEqual(byId.panel.also, ["applet:tray"], "the dock step outlines the tray too");
  assert.match(byId.assistant.caption, /talk or type/u);
  assert.match(byId.assistant.caption, /asks before anything risky/u, "the Assistant step says how it is kept in check");
  assert.match(byId.settings.caption, /administrator unlocks Settings/u, "the lock model");
  assert.match(byId.settings.caption, /AppMage Account/u);
  assert.ok(byId.settings.targets.includes("dock:org.appmage.Settings"));
  assert.deepEqual(byId.apps.chips, Object.keys(TOUR_CHIPS), "the last step offers the Assistant chips");
  for (const step of TOUR_STEPS) {
    if (step.hello) { assert.deepEqual(step.targets, []); continue; }
    assert.ok(step.targets.length > 0, `${step.id} points at a real control`);
    assert.ok(step.targets.every((t) => /^(applet|dock):\S+$/u.test(t)), `${step.id} targets are applet:/dock:`);
  }
  assert.ok(TOUR_STEPS.find((s) => s.id === "assistant").targets.includes("applet:agenttrigger"));
});

test("each step's payload says where it is in the tour; the index is clamped; the last carries the chips", () => {
  const first = tourStepPayload(0);
  assert.equal(first.chips, undefined);
  assert.equal(first.hello, true);
  assert.deepEqual(tourStepPayload(2).also, ["applet:tray"]);
  assert.equal(tourStepPayload(1).advanceOnClick, true, "the launcher step goes on when the person clicks it");
  assert.deepEqual(tourStepPayload(TOUR_STEPS.length - 1).chips.map((c) => c.id), Object.keys(TOUR_CHIPS));
  assert.equal(tourStepPayload(TOUR_STEPS.length - 1).chips[0].text, "What can you do?");
  // The wake-word step is left out unless the wake word is off and voice works: the count is what the person sees.
  assert.deepEqual(first.tour, { index: 0, position: 0, count: TOUR_STEPS.length - 1, step: "hello", first: true, last: false });
  assert.equal(tourStepPayload(0, { wakeEnabled: false, voiceReady: true }).tour.count, TOUR_STEPS.length);
  assert.deepEqual(first.voice, { ready: false, why: "unavailable" });
  assert.equal(first.translate, true);
  assert.equal(tourStepPayload(TOUR_STEPS.length - 1).tour.last, true);
  assert.equal(tourStepPayload(99).tour.index, TOUR_STEPS.length - 1);
  assert.equal(tourStepPayload(-3).tour.index, 0);
});

test("it starts by itself only when not seen and nobody is connected remotely; an unfinished tour resumes", () => {
  assert.deepEqual(shouldAutoStart({ state: {} }), { start: true, index: 0 });
  assert.deepEqual(shouldAutoStart({ state: {}, liveMedium: true }), { start: false, reason: "live-medium" });
  const v = TOUR_VERSION;
  assert.deepEqual(shouldAutoStart({ state: { inProgress: true, step: 3, stepVersion: v } }), { start: true, index: 3 });
  assert.equal(startIndex({ step: 4, completed: false, stepVersion: v }, { resume: true }), 4);
  assert.equal(startIndex({ step: 4, completed: false, stepVersion: v }), 0, "asking for the tour starts at the beginning");
  assert.equal(startIndex({ step: 4, completed: true, stepVersion: v }, { resume: true }), 0, "a finished tour starts over");
  // wakeword (index 5) is left out for this person, so Settings (index 6) is the card's "Step 6 of 7".
  assert.deepEqual(tourStatus({ seenVersion: v, completed: false, step: 6, stepVersion: v }),
    { seen: true, completed: false, inProgress: false, step: 6, count: TOUR_STEPS.length, position: 5, shown: TOUR_STEPS.length - 1, canResume: true });
  // A place saved by tour v1 is in v1's numbering: Continue would land on the wrong step, so it starts over.
  assert.equal(startIndex({ step: 4, completed: false, seenVersion: 1 }, { resume: true }), 0);
  assert.equal(tourStatus({ step: 4, completed: false, seenVersion: 1 }).canResume, false);
  assert.deepEqual(shouldAutoStart({ state: { inProgress: true, step: 3 } }), { start: true, index: 0 });
  assert.equal(shouldAutoStart({ state: { seenVersion: TOUR_VERSION } }).reason, "seen");
  assert.equal(shouldAutoStart({ state: {}, remoteSessions: [{ sessionId: "a", state: "streaming" }] }).reason, "remote-session");
  assert.deepEqual(shouldAutoStart({ state: {}, remoteSessions: [{ sessionId: "a", state: "closed" }] }), { start: true, index: 0 });
});

test("every caption and title is translated in all five languages", async () => {
  const dir = path.join(here, "../src/client/i18n");
  for (const lang of ["en", "ar", "es", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(path.join(dir, `${lang}.json`), "utf8"));
    for (const step of TOUR_STEPS) {
      for (const text of [step.title, step.caption, ...(step.chips || []).map((id) => TOUR_CHIPS[id])]) {
        assert.ok(typeof dict[text] === "string" && dict[text].length > 0, `${lang}: ${text}`);
        if (lang !== "en") assert.notEqual(dict[text], text, `${lang} is really translated: ${text}`);
      }
    }
    for (const key of ["Welcome tour", "Welcome", "Skip", "Back", "Next", "Done", "Take the tour", "Continue the tour", "Close the tour", "Try asking the Assistant:", "Step {n} of {count}"]) assert.ok(dict[key], `${lang}: ${key}`);
    assert.match(dict["Step {n} of {count}"], /\{n\}[\s\S]*\{count\}/u, `${lang}: keeps its placeholders`);
  }
});

test("show me how can point at a panel or dock control", () => {
  assert.deepEqual(showHowPayload({ caption: "Here", control: "launcher" }).payload.targets, ["applet:launcher", "dock:launcher"]);
  assert.deepEqual(showHowPayload({ caption: "Here", control: "dock:org.appmage.Files" }).payload.targets, ["dock:org.appmage.Files"]);
});

function rpcWith({ configDir, remote = [], language = "en" }) {
  const emitted = [];
  const asked = [];
  const launched = [];
  const appServer = {
    io: { emit: (event, payload) => emitted.push([event, payload]) },
    getService: async (name) => {
      if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => configDir, getSettings: async () => ({ language }) };
      if (name === "RemoteSessionService") return { listActive: () => remote };
      if (name === "AIAgentService") return { converse: async (threadId, text) => asked.push([threadId, text]) };
      if (name === "DesktopAppRegistryService") return { launchApp: async (id, opts) => launched.push([id, opts]) };
      throw new Error(`unexpected ${name}`);
    },
  };
  return { rpc: new DesktopWindowRpc(null, appServer), emitted, asked, launched };
}

test("startWelcomeTour shows the first step; auto start honours seen and remote sessions; ending marks it seen", async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "tour-"));
  const remote = rpcWith({ configDir, remote: [{ sessionId: "phone", state: "streaming" }] });
  assert.deepEqual(await remote.rpc.startWelcomeTour({ auto: true }), { ok: true, shown: false, reason: "remote-session" });
  assert.equal(remote.emitted.length, 0);

  const { rpc, emitted } = rpcWith({ configDir });
  const started = await rpc.startWelcomeTour({ auto: true });
  assert.equal(started.shown, true);
  assert.equal(emitted[0][0], "assistant:show-how");
  assert.equal(emitted[0][1].tour.index, 0);

  await rpc.welcomeTourStep({ index: 3 });
  assert.equal(emitted.at(-1)[1].tour.step, "quicksettings");

  assert.deepEqual(await rpc.endWelcomeTour({ completed: false, step: 2 }), { ok: true, seen: true });
  assert.equal(emitted.at(-1)[0], "assistant:show-how-end");
  const state = await readAppState(configDir, TOUR_APP_ID);
  assert.equal(state.seenVersion, TOUR_VERSION);
  assert.equal(state.lastStep, 2);

  assert.equal((await rpc.startWelcomeTour({ auto: true })).reason, "seen", "once per user");
  assert.equal((await rpc.startWelcomeTour({})).shown, true, "asking for it always shows it");
});

test("first login: shown once; not again after Done or Skip; a logout mid-tour resumes; re-run always works", async () => {
  // Done.
  const doneDir = await mkdtemp(path.join(os.tmpdir(), "tour-done-"));
  const done = rpcWith({ configDir: doneDir });
  assert.equal((await done.rpc.startWelcomeTour({ auto: true })).shown, true, "the first login shows it");
  await done.rpc.welcomeTourStep({ index: 7 });
  await done.rpc.endWelcomeTour({ completed: true, step: 7 });
  assert.equal((await done.rpc.startWelcomeTour({ auto: true })).shown, false, "not again after Done");
  assert.equal((await done.rpc.getWelcomeTourState()).canResume, false);

  // Skip on the first step.
  const skipDir = await mkdtemp(path.join(os.tmpdir(), "tour-skip-"));
  const skip = rpcWith({ configDir: skipDir });
  await skip.rpc.startWelcomeTour({ auto: true });
  await skip.rpc.endWelcomeTour({ completed: false, step: 0 });
  assert.equal((await skip.rpc.startWelcomeTour({ auto: true })).reason, "seen", "not again after Skip");

  // Logged out on Quick Settings (index 3) without ending it: the next login resumes there.
  const cutDir = await mkdtemp(path.join(os.tmpdir(), "tour-cut-"));
  const first = rpcWith({ configDir: cutDir });
  await first.rpc.startWelcomeTour({ auto: true });
  await first.rpc.welcomeTourStep({ index: 3 });
  const second = rpcWith({ configDir: cutDir });
  const resumed = await second.rpc.startWelcomeTour({ auto: true });
  assert.equal(resumed.shown, true);
  assert.equal(second.emitted.at(-1)[1].tour.step, "quicksettings", "resumes at the step it was on");

  // Skipped part way: Settings offers to continue there; re-running starts over.
  await second.rpc.endWelcomeTour({ completed: false, step: 3 });
  const status = await second.rpc.getWelcomeTourState();
  assert.equal(status.canResume, true);
  assert.equal(status.step, 3);
  await second.rpc.startWelcomeTour({ resume: true });
  assert.equal(second.emitted.at(-1)[1].tour.index, 3);
  await second.rpc.startWelcomeTour({});
  assert.equal(second.emitted.at(-1)[1].tour.index, 0, "re-run starts at the beginning");
});

test("a chip on the last step ends the tour and asks the Assistant that question, in the person's language", async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "tour-ask-"));
  const { rpc, emitted, asked, launched } = rpcWith({ configDir, language: "es" });
  const result = await rpc.welcomeTourAsk({ chip: "capabilities" });
  assert.equal(result.ok, true);
  assert.equal(asked[0][1], "¿Qué puedes hacer?");
  assert.equal(asked[0][0], result.threadId);
  assert.deepEqual(launched[0], ["org.appmage.Agent", { threadId: result.threadId }]);
  assert.ok(emitted.some(([event]) => event === "assistant:show-how-end"));
  const state = await readAppState(configDir, TOUR_APP_ID);
  assert.equal(state.completed, true);
  assert.equal((await rpc.startWelcomeTour({ auto: true })).reason, "seen");
});

test("the Assistant can start the tour (catalogued, everyday, teach-only) and asking for it is an intent", async () => {
  const source = await readFile(path.join(here, "../src/server/rpc/DesktopWindowRpc.js"), "utf8");
  assert.match(source, /intents: \["show me the welcome tour"/u);
  const catalogue = JSON.parse(await readFile(path.join(here, "../../../../../project/agent-contracts/generated/catalogue.json"), "utf8"));
  const text = JSON.stringify(catalogue);
  assert.ok(text.includes("DesktopWindowRpc.startWelcomeTour"), "in the agent catalogue");
  assert.ok(text.includes("show me the welcome tour"), "catalogue regenerated with the new intent");
  assert.ok(!/"DesktopWindowRpc\.welcomeTourAsk"[^}]*"agent":\s*true/u.test(text));
});

test("the wake-word step is shown only when the wake word is off and the Assistant can use voice; Next and Back step over it", () => {
  const wake = TOUR_STEPS.find((s) => s.id === "wakeword");
  const at = TOUR_STEPS.indexOf(wake);
  assert.equal(tourStepSkipped(wake, { wakeEnabled: false, voiceReady: true }), false);
  assert.equal(tourStepSkipped(wake, { wakeEnabled: true, voiceReady: true }), true, "already on");
  assert.equal(tourStepSkipped(wake, { wakeEnabled: false, voiceReady: false }), true, "voice not ready (readiness)");
  assert.equal(tourStepSkipped(wake, {}), true, "unknown leaves it out");
  assert.equal(shownIndex(at, 1, {}), at + 1, "Next steps over it");
  assert.equal(shownIndex(at, -1, {}), at - 1, "Back steps over it");
  const payload = tourStepPayload(at, { wakeEnabled: false, voiceReady: true, mic: "muted" });
  assert.deepEqual(payload.wake, { phrase: TOUR_WAKE_PHRASE, enabled: false, mic: "muted" });
  assert.match(wake.caption, /stays on this computer; nothing is sent until you say them/u, "the wake word spec's privacy promise");
  assert.deepEqual(tourStepPayload(1, { voiceReady: false, voiceWhy: "sign-in" }).voice, { ready: false, why: "sign-in" },
    "the plain reason travels with the step, not the Settings sentence with provider names");
  assert.deepEqual(tourStepPayload(1, { voiceReady: false }).voice, { ready: false, why: "unavailable" });
  assert.deepEqual(tourStepPayload(1, { voiceReady: true, voiceWhy: "sign-in" }).voice, { ready: true, why: null });
});

test("the RPC reads the wake word, readiness and the microphone for the step, and Back skips the wake word too", async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "tour-wake-"));
  const emitted = [];
  let wake = false;
  let readiness = { voice: true, reason: "ready" };
  const appServer = {
    io: { emit: (event, payload) => emitted.push([event, payload]) },
    getService: async (name) => {
      if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => configDir, helpers: { Audio: { getAudioState: async () => ({ sources: [{ id: 1 }], inputMuted: false }) } } };
      if (name === "AIAgentService") return { settingsStore: { read: async () => ({ wakeWord: { enabled: wake } }) }, backendManager: { getReadiness: async () => readiness } };
      throw new Error(`unexpected ${name}`);
    },
  };
  const rpc = new DesktopWindowRpc(null, appServer);
  const at = TOUR_STEPS.findIndex((s) => s.id === "wakeword");
  await rpc.welcomeTourStep({ index: at });
  assert.equal(emitted.at(-1)[1].tour.step, "wakeword");
  assert.deepEqual(emitted.at(-1)[1].wake, { phrase: TOUR_WAKE_PHRASE, enabled: false, mic: "ok" });
  assert.equal(emitted.at(-1)[1].voice.ready, true);
  wake = true;
  await rpc.welcomeTourStep({ index: at + 1 });
  await rpc.welcomeTourStep({ index: at });
  assert.equal(emitted.at(-1)[1].tour.step, "assistant", "Back from Settings steps over a wake word already on");
  readiness = { voice: false, chat: true, reason: "needs-account", voiceAction: "account-sign-in", voiceMessage: "Voice needs your AppMage Account or your own Deepgram account." };
  await rpc.welcomeTourStep({ index: 1 });
  assert.deepEqual(emitted.at(-1)[1].voice, { ready: false, why: "sign-in" }, "not signed in: the welcome says sign in, in plain words");
  readiness = { voice: false, chat: false, reason: "offline", action: "network-settings" };
  await rpc.welcomeTourStep({ index: 1 });
  assert.deepEqual(emitted.at(-1)[1].voice, { ready: false, why: "offline" });
});

test("the tour's new words are translated in all five languages", async () => {
  const dir = path.join(here, "../src/client/i18n");
  const keys = ["Show me around", "Not now", "Try it: click the highlighted control.", "That's it! You found it.", "Turn on the wake word",
    "Turning on the wake word…", "The wake word is on. Try it now: say it out loud.", "Heard you! That's all it takes.",
    "The wake word didn't turn on. You can turn it on later in Settings › Assistant.", "No microphone found. Connect one to use the wake word.",
    "Your microphone is muted. Unmute it in Quick Settings to use the wake word.", "Read instead", "Read aloud",
    "Spark is off, so this tour is text only. You can turn Spark on in Settings › Assistant.", "Spark can't speak right now, so the tour is text only.",
    "Sign in to your AppMage Account to hear Spark. For now I'll show the steps as text.", "You're offline, so Spark can't speak yet. For now I'll show the steps as text.",
    "Spoken narration isn't available in your language yet.", "Spark's voice is off. You can read along.", "Spark reads each step aloud."];
  for (const lang of ["en", "ar", "es", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(path.join(dir, `${lang}.json`), "utf8"));
    for (const key of keys) {
      assert.ok(typeof dict[key] === "string" && dict[key].length > 0, `${lang}: ${key}`);
      if (lang !== "en") assert.notEqual(dict[key], key, `${lang} is really translated: ${key}`);
    }
  }
});
