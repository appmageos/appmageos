// Chat's voice messages with a microphone that plays a test tone: a virtual one in the session's own sound server, there only
// for this run. What it records is measured, so a silent recording fails. Nothing is sent.
// Run: just test-app-script <instance> <uid> chat/tests/live/voice.live.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Chat", name: "Chat" });
const word = `live${Date.now().toString(36)}`, runtime = `/run/user/${app.uid}`, { uid, gid } = await stat(runtime);
const row = (item) => `.chat-list-card[data-conv-id=${JSON.stringify(item.id)}]`;
const BOX = "#chat-composer-input", RECORDED = "audio.voice-draft";
const click = (selector) => ({ action: "click", selector });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 15_000 });
const pause = (ms) => ({ action: "sleep", ms });
const chat = (method, params = {}) => app.rpc(`ChatRpc.${method}`, params);
const recordings = async () => ((await chat("getDraft", { conversationId: anna.id }))?.attachments || []).filter((file) => file.kind === "voice");
const asPerson = (command, args) => ["setpriv", ["--reuid", String(uid), "--regid", String(gid), "--clear-groups", "env", `XDG_RUNTIME_DIR=${runtime}`, command, ...args]];
const pactl = async (...args) => (await exec(...asPerson("pactl", args), { timeout: 15_000 })).stdout.trim();

/** One second of a 440 Hz tone, played round and round. */
function tone() {
  const rate = 48_000, wav = Buffer.alloc(44 + rate * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + rate * 2, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(rate * 2, 40);
  for (let i = 0; i < rate; i += 1) wav.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / rate) * 12_000), 44 + i * 2);
  return wav;
}

let folder = null, player = null, playing = true;
app.cleanup(() => (folder ? rm(folder, { recursive: true, force: true }) : null));
async function microphone() {
  const before = await pactl("get-default-source").catch(() => "");
  const sink = `appmage_${word}`, load = async (...args) => { const id = await pactl("load-module", ...args); app.cleanup(() => pactl("unload-module", id)); };
  await load("module-null-sink", `sink_name=${sink}`, "channels=1", "channel_map=mono");
  await load("module-remap-source", `master=${sink}.monitor`, `source_name=${sink}_mic`, "channels=1", "channel_map=mono");
  if (before) app.cleanup(() => pactl("set-default-source", before));
  await pactl("set-default-source", `${sink}_mic`);
  folder = await mkdtemp(path.join(runtime, "appmage-live-voice-"));
  const file = path.join(folder, "tone.wav");
  await writeFile(file, tone());
  for (const item of [folder, file]) await chown(item, uid, gid);
  const play = () => { if (playing) { player = spawn(...asPerson("pw-play", ["--target", sink, file]), { stdio: "ignore" }); player.once("exit", play); player.once("error", () => {}); } };
  app.cleanup(() => { playing = false; player?.kill(); });
  play();
}
const cutShort = () => { app.finish().finally(() => process.exit(1)); };
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, cutShort);

/** What was kept, as sound: its length in seconds and its loudness in dB. */
async function heard({ blobId }) {
  const [data] = await app.person([{ action: "eval", code: `const r = await fetch("/api/blobs/" + encodeURIComponent(${JSON.stringify(blobId)})); if (!r.ok) throw new Error("The recording is not there: " + r.status); return btoa(String.fromCharCode(...new Uint8Array(await r.arrayBuffer())));` }]);
  const file = path.join(folder, "heard.ogg");
  await writeFile(file, Buffer.from(data, "base64"));
  const { stderr } = await exec("ffmpeg", ["-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-"], { timeout: 30_000 });
  const [, minutes, seconds] = /Duration: \d+:(\d+):([\d.]+)/u.exec(stderr) || [];
  return { seconds: Number(minutes) * 60 + Number(seconds), loud: Number(/max_volume: (-?[\d.]+)/u.exec(stderr)?.[1]) };
}
const soundsRight = async (file) => { const { seconds, loud } = await heard(file); assert.ok(seconds > 1 && seconds < 30, `${seconds} seconds long`); assert.ok(loud > -30, `only ${loud} dB: the microphone was not heard`); };
const none = () => app.until(async () => !(await recordings()).length, "A recording is still in the message box");

let anna = null;
try {
  await microphone().catch((error) => { app.stopped = `There is no virtual microphone here: ${String(error.stderr || error.message).trim().slice(0, 200)}`; });
  if (!app.stopped) {
    const local = (await chat("getSources")).find((source) => source.providerType === "local");
    anna = await chat("createDirectConversation", { email: `anna.${word}@example.test`, title: `Anna ${word}`, ...(local ? { sourceId: local.id } : {}) });
    app.cleanup(() => chat("deleteConversation", { conversationId: anna.id }));
  }
  const showAnna = () => app.person([wait(row(anna)), click(row(anna)), wait(`${row(anna)}.active`), wait(BOX), pause(300)]);

  await app.test("The microphone button records, and Stop puts it into the message box", { job: ["record-voice", "stop-voice"], way: "person" }, async () => {
    await app.openFromLauncher();
    await showAnna();
    await app.person([click("#btn-voice"), wait("#btn-voice-done"), pause(2500), click("#btn-voice-done"), wait(RECORDED)]);
    const files = await app.until(async () => { const all = await recordings(); return all.length && all; }, "The recording is not in the draft");
    assert.equal(files.length, 1);
    await soundsRight(files[0]);
    assert.deepEqual(await chat("getMessages", { conversationId: anna.id, limit: 10 }), [], "it was sent");
  });
  await app.test("A recording that was sent can be played", { job: "record-voice", way: "person" }, async () => {
    await app.person([click("#btn-voice"), wait("#btn-voice-done"), pause(1500), click("#btn-voice-done"), wait(RECORDED), click("#btn-send-message"), wait("audio.timeline-audio")]);
    const [seconds] = await app.person([{ action: "eval", code: `const audio = document.querySelector("audio.timeline-audio"); audio.muted = true; await audio.play(); await new Promise((r) => setTimeout(r, 700)); const at = audio.currentTime; audio.pause(); return at;` }]);
    assert.ok(seconds > 0.2, `it stands at ${seconds}`);
    await none();
  });
  await app.test("Remove throws the recording away", { job: "discard-voice", way: "person" }, async () => {
    await app.person([click("#btn-voice"), wait("#btn-voice-done"), pause(1200), click("#btn-voice-done"), wait(RECORDED), click(".chip-remove"), wait(RECORDED, "absent")]);
    await none();
    await app.person([click("#btn-voice"), wait("#btn-voice-done"), pause(1200), click("#btn-voice-discard"), wait("#btn-voice-done", "absent")]);
    await none();
  });
  await app.test("The Assistant records and stops the same way", { job: ["record-voice", "stop-voice"], way: "assistant" }, async () => {
    assert.equal((await app.assistant("chat.voice.record")).success, true);
    await app.person([wait("#btn-voice-done"), pause(2500)]);
    assert.equal((await app.assistant("chat.voice.stop")).success, true);
    const [file] = await app.until(async () => { const all = await recordings(); return all.length && all; }, "The recording is not in the draft");
    await soundsRight(file);
  });
  await app.test("Thrown away by the Assistant it is gone", { job: "discard-voice", way: "assistant" }, async () => {
    assert.equal((await app.assistant("chat.voice.discard")).success, true);
    await none();
  });
  await app.test("There is one recording at a time, and nothing to stop or throw away without one", { job: ["record-voice", "stop-voice", "discard-voice"], way: "failure" }, async () => {
    assert.equal((await app.assistant("chat.voice.discard")).success, false);
    await assert.rejects(app.assistant("chat.voice.stop"));
    await app.assistant("chat.voice.record");
    await app.person([wait("#btn-voice-done"), pause(1200)]);
    assert.equal((await app.assistant("chat.voice.record")).success, false);
    await app.person([wait("#btn-voice-done")]);
    await app.assistant("chat.voice.discard");
    await none();
  });
  await app.test("A recording is still in the message box after closing and opening; a thrown away one is not", { job: ["record-voice", "stop-voice", "discard-voice"], way: "reopen" }, async () => {
    await app.person([click("#btn-voice"), wait("#btn-voice-done"), pause(2500), click("#btn-voice-done"), wait(RECORDED)]);
    const [file] = await app.until(async () => { const all = await recordings(); return all.length && all; }, "The recording is not in the draft");
    await app.close();
    await app.openFromLauncher();
    await showAnna();
    await app.person([wait(RECORDED)]);
    assert.deepEqual((await recordings()).map((item) => item.blobId), [file.blobId]);
    await soundsRight(file);
    await app.person([click(".chip-remove"), wait(RECORDED, "absent")]);
    await none();
    await app.close();
    await app.openFromLauncher();
    await showAnna();
    await app.person([wait(RECORDED, "absent")]);
  });
} finally {
  await app.finish();
}
