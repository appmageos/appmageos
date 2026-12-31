// Settings > Sound shows and says what is so (docs/panels/audio.md): the real category volumes, no invented volume when
// the sound system does not answer, and no "Saved" for a change it refused.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null } });
const { default: AudioPanel } = await import("../src/client/components/panels/AudioPanel.js");

const STATE = { volume: 40, muted: false, inputVolume: 60, inputMuted: false, sinks: [{ id: 1, name: "Speaker" }, { id: 2, name: "Headset" }], sources: [{ id: 3, name: "Mic" }], defaultSinkId: 1, defaultSourceId: 3 };
const VOLUMES = { media: 40, notification: 15, communication: 25, voice: 35 };
const down = new Error("org.freedesktop.raw");

function open(answers = {}) {
  const calls = [];
  const all = { "OSConfigurationRpc.getAudioState": STATE, "AudioEngineRpc.getCategoryVolumes": VOLUMES, ...answers };
  const shell = countingShell({ calls, rpc: async (method, params) => {
    calls.push([method, params]);
    const answer = typeof all[method] === "function" ? all[method](params) : all[method];
    if (answer instanceof Error) throw answer;
    return structuredClone(answer ?? {});
  } });
  return { shell, panel: new AudioPanel(), container: fakeContainer() };
}
async function drawn(answers) {
  const page = open(answers);
  await page.panel.render(page.shell, page.container);
  await page.panel.bindEvents(page.shell, page.container);
  return page;
}

test("the category volumes are the stored ones", async () => {
  const { container } = await drawn();
  for (const [id, value] of [["media", 40], ["notif", 15], ["comm", 25], ["voice", 35]]) assert.match(container.innerHTML, new RegExp(`id="cat-${id}-slider"[^>]*value="${value}"`, "u"), id);
});

test("a volume that can't be read is not invented", async () => {
  for (const method of ["OSConfigurationRpc.getAudioState", "AudioEngineRpc.getCategoryVolumes"]) {
    const { panel, shell, container } = open({ [method]: down });
    await assert.rejects(panel.render(shell, container), down);
    assert.equal(container.innerHTML, "");
  }
});

test("a category volume that was not saved goes back and is said", async () => {
  for (const [answer, value, type] of [[down, "15", "error"], [{ success: true }, "70", "success"]]) {
    const { shell, container } = open({ "AudioEngineRpc.setCategoryVolume": answer });
    const slider = container.querySelector("#cat-notif-slider");
    slider.value = "15";
    await new AudioPanel().bindEvents(Object.assign(shell, { settings: {} }), container);
    slider.value = "70";
    await slider.fire("change");
    assert.deepEqual([slider.value, shell.statuses.at(-1)?.type], [value, type]);
    assert.doesNotMatch(shell.statuses.at(-1).text, /freedesktop/u);
  }
});

test("a sound that was not played is said, a muted one with its reason", async () => {
  for (const [answer, said] of [[down, /could not be played/u], [{ played: false, reason: "no-sound" }, /could not be played/u], [{ played: false, reason: "muted" }, /muted/u], [{ played: true }, null]]) {
    const { shell, container } = await drawn({ "AudioEngineRpc.playEvent": answer });
    await container.querySelector(".btn-sound-sample").fire("click");
    if (said) assert.match(shell.statuses.at(-1).text, said); else assert.deepEqual(shell.statuses, []);
  }
  const { shell, container } = await drawn({ "OSConfigurationRpc.testSpeaker": () => false });
  shell.rpc = async () => false;
  await container.querySelector(".btn-speaker-test").fire("click");
  assert.match(shell.statuses.at(-1).text, /could not be played/u);
});

test("Saved only when the sound system took the change over; a new device keeps its own volume", async () => {
  const save = async (change, after) => {
    let saved = false;
    const page = await drawn({ "OSConfigurationRpc.saveSettings": () => { saved = true; return true; }, "OSConfigurationRpc.getAudioState": () => (saved ? { ...STATE, ...after } : STATE) });
    Object.assign(page.shell.settings, change);
    return page.panel.save(page.shell);
  };
  assert.equal(await save({ volume: 80 }, { volume: 80 }), true);
  await assert.rejects(save({ volume: 80 }, {}), /did not take over/u);
  await assert.rejects(save({ inputMuted: true }, {}), /did not take over/u);
  assert.equal(await save({ defaultSinkId: 2 }, { defaultSinkId: 2, volume: 95 }), true);
  await assert.rejects(save({ defaultSinkId: 2 }, {}), /did not take over/u);
});

test("the microphone test ends when the page is left by any way, and one that stops by itself is said", async () => {
  const handlers = {};
  const page = open();
  page.shell.socket = { on: (name, run) => { handlers[name] = run; }, off() {} };
  await page.panel.render(page.shell, page.container);
  await page.panel.bindEvents(page.shell, page.container);
  const press = () => page.container.querySelector("#btn-toggle-mic-test").fire("click");
  await press();
  page.panel.destroy();
  await Promise.resolve();
  assert.equal(page.shell.calls.at(-1)[0], "OSConfigurationRpc.stopMicMonitoring");
  await press();
  handlers.MIC_LEVEL({ level: 0, ended: true });
  assert.equal(page.panel.isMonitoringMic, false);
  assert.match(page.shell.statuses.at(-1).text, /stopped by itself/u);
});
