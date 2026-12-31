// Settings → Assistant → "Voice on this computer".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LOCAL_VOICE_STATES, LocalVoiceSection } from "../src/client/components/panels/helpers/LocalVoiceSection.js";

const VOICES = [
  { voiceId: "zoey", name: "Zoey", accent: "american", gender: "female" },
  { voiceId: "hugh", name: "Hugh", accent: "british", gender: "male" },
];

function page(state, { sample = null } = {}) {
  const el = () => ({
    hidden: true, disabled: false, checked: false, value: "", textContent: "", innerHTML: "", heard: {},
    addEventListener(name, run) { this.heard[name] = run; }, setAttribute() {}, removeAttribute() {},
    parts: { i: { className: "" }, span: { textContent: "" } }, querySelector(part) { return this.parts[part]; },
  });
  const els = Object.fromEntries(["", "-enabled", "-state", "-name", "-sample", "-problem"].map((id) => [`#aia-local-voice${id}`, el()]));
  const calls = [];
  const section = new LocalVoiceSection({ t: (k) => k, escape: (v) => String(v).replace(/</g, "&lt;") });
  Object.defineProperty(section, "log", { value: { warn() {} } });
  section.voice = "hugh";
  const socket = { heard: {}, on(n, f) { this.heard[n] = f; }, off(n) { delete this.heard[n]; } };
  const answer = { current: state };
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method.endsWith("getLocalVoiceState")) return answer.current;
    if (method.endsWith("getVoices")) return VOICES;
    return sample ? sample() : { audioBase64: "AA==", mimeType: "audio/wav" };
  };
  return { section, els, calls, socket, answer, root: { querySelector: (id) => els[id] }, rpc };
}

test("off by default, and the controls wait for the switch", () => {
  const { section } = page();
  assert.match(section.html({}), /id="aia-local-voice" hidden/u);
  assert.match(section.html({}), /id="aia-local-voice-enabled"[^>]*aria-label="[^"]+" >/u);
  assert.match(section.html({}), /id="aia-local-voice-name"[^>]* disabled/u);
  assert.match(section.html({ localSpeechEnabled: true }), /id="aia-local-voice-enabled"[^>]* checked/u);
});

test("not shown and nothing saved where it is not offered", async () => {
  const p = page({ offered: false, state: "unavailable" });
  await p.section.bind(p.root, p.rpc, p.socket);
  assert.equal(p.els["#aia-local-voice"].hidden, true);
  assert.deepEqual(p.section.read(p.root), {});
  assert.equal(p.calls.length, 1);
});

test("one plain line says why the online voice is used; the event brings the new state", async () => {
  const p = page({ offered: true, state: "checking" });
  await p.section.bind(p.root, p.rpc, p.socket);
  const line = p.els["#aia-local-voice-state"];
  assert.equal(line.textContent, LOCAL_VOICE_STATES.checking);
  for (const state of ["ready", "stopped", "slow", "language", "memory", "sign-in", "waiting"]) {
    p.answer.current = { offered: true, state };
    await p.socket.heard["local-voice-state-changed"]();
    assert.equal(line.textContent, LOCAL_VOICE_STATES[state]);
    assert.equal(line.hidden, false);
  }
  p.answer.current = { offered: true, state: "off" };
  await p.section.refresh();
  assert.equal(line.hidden, true);
});

test("the voices are grouped, the stored one is chosen, and both values are saved", async () => {
  const p = page({ offered: true, state: "ready" });
  await p.section.bind(p.root, p.rpc, p.socket);
  const list = p.els["#aia-local-voice-name"];
  assert.match(list.innerHTML, /<optgroup label="American, female"><option value="zoey"/u);
  assert.match(list.innerHTML, /value="hugh" selected/u);
  assert.doesNotMatch(list.innerHTML, /British, female/u, "no empty group");
  p.els["#aia-local-voice-enabled"].checked = true;
  list.value = "zoey";
  assert.deepEqual(p.section.read(p.root), { localSpeechEnabled: true, localSpeechVoice: "zoey" });
});

test("a sample stops with the switch, another voice or a closed page, also while it is being made", async () => {
  const made = [];
  globalThis.Audio = class { constructor() { this.playing = false; made.push(this); } async play() { this.playing = true; } pause() { this.playing = false; } };
  const p = page({ offered: true, state: "ready" });
  await p.section.bind(p.root, p.rpc, p.socket);
  const list = p.els["#aia-local-voice-name"];
  list.value = "hugh";
  await p.section.playSample();
  assert.equal(p.calls.at(-1)[0], "VoiceSelectorRpc.getVoiceSample");
  assert.equal(p.calls.at(-1)[1].voiceId, "hugh");
  assert.equal(made[0].playing, true);
  list.heard.change();
  assert.equal(made[0].playing, false);
  await p.section.playSample();
  p.els["#aia-local-voice-enabled"].heard.change();
  assert.equal(made[1].playing, false);
  const late = p.section.playSample();
  p.section.destroy();
  await late;
  assert.equal(made.length, 2, "nothing plays after the page is closed");
  assert.equal(p.socket.heard["local-voice-state-changed"], undefined);
  delete globalThis.Audio;
});

test("a sample that is being made can be stopped, and a failed one says so until the next try", async () => {
  globalThis.Audio = class { async play() {} pause() {} };
  let give;
  const answers = [() => new Promise((resolve) => { give = resolve; }), () => { throw new Error("no"); }, () => ({ audioBase64: "AA==" })];
  const p = page({ offered: true, state: "ready" }, { sample: () => answers.shift()() });
  await p.section.bind(p.root, p.rpc, p.socket);
  const button = p.els["#aia-local-voice-sample"], problem = p.els["#aia-local-voice-problem"], state = p.els["#aia-local-voice-state"];
  const press = button.heard.click;
  press();
  assert.match(button.parts.i.className, /spin/u);
  assert.equal(button.parts.span.textContent, "Stop");
  press();
  assert.equal(button.parts.span.textContent, "Listen");
  give({ audioBase64: "AA==" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(p.section.audio, null, "a stopped sample never plays");
  await p.section.playSample();
  assert.equal(problem.hidden, false);
  assert.equal(problem.textContent, "The sample could not be played.");
  assert.equal(state.textContent, LOCAL_VOICE_STATES.ready, "the state of the next conversation stays readable");
  assert.equal(button.parts.span.textContent, "Listen");
  await p.section.playSample();
  assert.equal(problem.hidden, true);
  assert.match(button.parts.i.className, /bi-stop-fill/u);
  p.section.destroy();
  delete globalThis.Audio;
});

test("every text exists in all five languages", () => {
  const { section } = page();
  const keys = [...section.html({}).matchAll(/data-i18n="([^"]+)"/gu)].map((m) => m[1]).concat(Object.values(LOCAL_VOICE_STATES), ["Listen", "Stop", "The sample could not be played."]);
  for (const lang of ["en", "es", "ar", "hi", "ta"]) {
    const words = JSON.parse(readFileSync(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of keys) assert.ok(words[key], `${lang}: ${key}`);
  }
});
