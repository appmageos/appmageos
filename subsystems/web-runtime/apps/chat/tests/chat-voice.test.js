// Chat usage.md, "Voice messages" (V1-V4), in the window. The microphone is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatComposer } from "../src/client/components/ChatComposer.js";
import { VoiceRecorder } from "../src/client/VoiceRecorder.js";
import { ScreenElement, withPage } from "./helpers/chat-screen.js";

const tick = (ms = 5) => new Promise((r) => { setTimeout(r, ms); });
const withVoice = (body) => () => withPage(async () => {
  const before = { recorder: globalThis.MediaRecorder, media: Object.getOwnPropertyDescriptor(navigator, "mediaDevices") };
  const s = { calls: [], live: 0, problem: null, answer: null, ids: 0 };
  globalThis.MediaRecorder = class extends EventTarget {
    static isTypeSupported(type) { return type.startsWith("audio/webm"); }
    constructor() { super(); this.state = "inactive"; this.mimeType = "audio/webm"; s.recorder = this; }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; queueMicrotask(() => { this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["sound"]) })); this.dispatchEvent(new Event("stop")); }); }
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => { if (s.problem) throw Object.assign(new Error("raw words"), { name: s.problem }); s.live += 1; return { getTracks: () => [{ stop: () => { s.live -= 1; } }] }; } } });
  const store = new ChatStateStore({ rpc: async (method, params) => {
    s.calls.push([method, params]);
    if (method === "ChatRpc.saveVoiceNote") return s.answer || { success: true, file: { blobId: `b${++s.ids}`, name: "voice.ogg", kind: "voice", mimeType: "audio/ogg; codecs=opus", durationMs: params.durationMs } };
    if (method === "ChatRpc.keepVoicePiece") { if (s.noDisk) return { success: false }; if (s.fromStart && params.from) { s.fromStart = false; return { success: false, fromStart: true }; } return { success: true }; }
    if (method === "ChatRpc.saveDraft") return { success: true, revision: 1 };
    return method === "ChatRpc.sendMessage" ? { success: true } : null;
  }, socket: { on() {}, off() {} } });
  const box = new ScreenElement(), composer = new ChatComposer(store);
  const open = (id) => { store.state.activeConversationId = id; composer.render(store.state); };
  composer.mount(box); open("ann");
  try { await body({ s, store, composer, box, open, called: (name) => s.calls.filter(([m]) => m === `ChatRpc.${name}`).map(([, p]) => p), files: (id) => store.compose.of(id).files.map((f) => f.blobId) }); } finally {
    composer.destroy(); store.destroy(); globalThis.MediaRecorder = before.recorder;
    if (before.media) Object.defineProperty(navigator, "mediaDevices", before.media); else delete navigator.mediaDevices;
  }
});

test("V1: a stopped recording is in the box and can be played; the microphone is off; nothing is sent", withVoice(async ({ s, store, composer, box, called, files }) => {
  assert.equal((await composer.recordVoice()).success, true);
  assert.deepEqual([s.live, composer.voice.status, box.querySelector("#chat-voice-bar").hidden], [1, "recording", false]);
  assert.equal((await composer.voice.finish()).success, true);
  assert.deepEqual([s.live, files("ann"), called("sendMessage").length, atob(called("saveVoiceNote")[0].data)], [0, ["b1"], 0, "sound"]);
  composer.render(store.state);
  assert.match(box.querySelector("#chat-attachment-chips-container").innerHTML, /<audio[^>]*src="\/api\/blobs\/b1"/u);
  await store.compose.discardVoice("ann", store.compose.of("ann").files[0]);
  await tick();
  assert.deepEqual([files("ann"), called("discardVoiceNote").find((p) => p.blobId), called("discardVoiceNote").find((p) => p.recordingId)], [[], { blobId: "b1" }, { recordingId: called("saveVoiceNote")[0].recordingId }]);
}));

test("V1: Send while recording sends it, once", withVoice(async ({ composer, called }) => {
  await composer.recordVoice();
  const first = composer._handleSend(), second = composer._handleSend();
  await first; await second;
  assert.deepEqual(called("sendMessage").map((p) => [p.conversationId, p.media.map((f) => f.blobId)]), [["ann", ["b1"]]]);
}));

test("V1: Send while the recording is being saved goes after that", withVoice(async ({ composer, called }) => {
  await composer.recordVoice();
  const saving = composer.voice.finish();
  assert.equal(composer.voice.status, "saving");
  await composer._handleSend(); await saving;
  assert.deepEqual(called("sendMessage").map((p) => p.media.map((f) => f.blobId)), [["b1"]]);
}));

test("V2: opening another chat, or closing, keeps the recording in the chat it was begun in", withVoice(async ({ s, composer, open, files }) => {
  await composer.recordVoice();
  open("ben"); await tick();
  assert.deepEqual([files("ann"), files("ben"), s.live], [["b1"], [], 0]);
  await composer.recordVoice();
  assert.equal(await composer.voice.flush(), true);
  assert.deepEqual([files("ben"), s.live], [["b2"], 0]);
}));

test("V3: without a microphone the reason is said, never the raw error", withVoice(async ({ s, composer }) => {
  for (const [name, words] of [["NotFoundError", /No microphone was found/u], ["NotAllowedError", /not allowed to use the microphone/u], ["NotReadableError", /could not be started/u]]) {
    s.problem = name;
    const res = await composer.recordVoice();
    assert.equal(res.success, false); assert.match(res.error, words);
    assert.equal(composer.voice.status, "idle");
  }
}));

test("V3: an unplugged microphone keeps what was recorded", withVoice(async ({ s, composer, files }) => {
  await composer.recordVoice(); s.recorder.stop(); await tick();
  assert.deepEqual(files("ann"), ["b1"]);
}));

test("V4: a recording that can't be saved stays, and holds the window open", withVoice(async ({ s, composer, files, called }) => {
  s.answer = { success: false, code: "NOT_STORED", error: "The recording could not be saved. It is still here: try again." };
  await composer.recordVoice();
  assert.equal(await composer.voice.flush(), false);
  assert.equal(composer.voice.status, "unsaved");
  s.answer = null;
  assert.equal(await composer.voice.flush(), true);
  assert.deepEqual([files("ann"), called("saveVoiceNote").map((p) => atob(p.data))], [["b1"], ["sound", "sound"]]);
  await composer.recordVoice(); composer.voice.discard(); await tick();
  assert.deepEqual([files("ann"), s.live, called("saveVoiceNote").length], [["b1"], 0, 2]);
}));

test("V5: while recording the new parts are stored; a part that failed goes with the next", withVoice(async ({ s, composer, called, open }) => {
  const before = VoiceRecorder.KEEP_MS; VoiceRecorder.KEEP_MS = 10;
  try {
    const part = (text) => s.recorder.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob([text]) }));
    const kept = () => called("keepVoicePiece").map((p) => [p.conversationId, p.from, atob(p.data)]);
    await composer.recordVoice();
    part("a"); part("b"); await tick(25); s.noDisk = true; part("c"); await tick(14); s.noDisk = false; part("d"); await tick(40);
    assert.deepEqual([kept()[0], kept().at(-1)], [["ann", 0, "ab"], ["ann", 2, "cd"]]);
    const count = kept().length; await tick(25);
    assert.equal(kept().length, count, "nothing new, nothing written");
    assert.equal(called("discardVoiceNote").length, 0);
    await composer.voice.finish(); await tick();
    const id = called("keepVoicePiece")[0].recordingId;
    assert.deepEqual([atob(called("saveVoiceNote")[0].data), called("saveVoiceNote")[0].recordingId, called("discardVoiceNote")], ["abcdsound", id, [{ recordingId: id }]]);
    const order = s.calls.map(([m]) => m); assert.ok(order.lastIndexOf("ChatRpc.saveDraft") < order.indexOf("ChatRpc.discardVoiceNote"), "the pieces go after the message box has it");
    open("ann"); await composer.recordVoice(); part("x"); await tick(25); composer.voice.discard(); await tick();
    assert.equal(called("discardVoiceNote").length, 2, "thrown away means deleted");
    await composer.recordVoice(); part("y"); await tick(25); composer.destroy(); await tick();
    assert.equal(called("discardVoiceNote").length, 2, "a window that goes away throws nothing away");
  } finally { VoiceRecorder.KEEP_MS = before; }
}));

test("V5: a recording that was cut off says so in the message box", withVoice(async ({ store, composer, box }) => {
  store.compose.addFiles("ann", [{ blobId: "b9", kind: "voice", name: "voice.ogg", durationMs: 9000, cutOff: true }]);
  composer.render(store.state);
  assert.match(box.querySelector("#chat-attachment-chips-container").innerHTML, /cut off here/u);
}));

test("V5: a recording that could be saved after all takes the place of its cut off copy; thrown away, both go", withVoice(async ({ s, store, composer, called, files }) => {
  const offered = async () => { store.compose.addFiles("ann", [{ blobId: "cut", kind: "voice", cutOff: true, recordingId: composer.voice.current.id }]); await tick(); };
  s.answer = { success: false, code: "NOT_STORED", error: "The recording could not be saved. It is still here: try again." };
  await composer.recordVoice(); await composer.voice.finish(); await offered();
  s.answer = { success: true, file: { blobId: "whole", kind: "voice", recordingId: composer.voice.current.id } };
  await composer.voice.finish(); await tick(20);
  assert.deepEqual([files("ann"), called("saveDraft").at(-1).attachments.map((f) => f.blobId)], [["whole"], ["whole"]]);
  await store.compose.discardVoice("ann", store.compose.of("ann").files[0]);
  await composer.recordVoice(); await offered(); composer.voice.discard(); await tick(20);
  assert.deepEqual(files("ann"), []);
}));

test("V5: pieces that were offered meanwhile are stored from the start again", withVoice(async ({ s, composer, called }) => {
  const before = VoiceRecorder.KEEP_MS; VoiceRecorder.KEEP_MS = 10;
  try {
    const part = (text) => s.recorder.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob([text]) }));
    await composer.recordVoice(); part("a"); await tick(25);
    s.fromStart = true; part("b"); await tick(40);
    assert.deepEqual(called("keepVoicePiece").slice(-1).map((p) => [p.from, atob(p.data)]), [[0, "ab"]]);
    composer.voice.discard(); await tick();
  } finally { VoiceRecorder.KEEP_MS = before; }
}));
