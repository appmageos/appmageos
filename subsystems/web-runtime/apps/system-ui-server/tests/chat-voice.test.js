// Chat usage.md, "Voice messages" (V1, V2, V4), on the session's side.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, readdir, utimes } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withChat, until, ANN } from "./helpers/chat-service.js";

const there = (p) => access(p).then(() => true, () => false);
const pathOf = async (service, id) => (await service.storage.getBlob(id))?.storagePath;

test("V1/V2: a recording waits in the draft over a restart and goes out once as a voice message", () => withChat(async (home) => {
  let service = await home.start();
  const ann = await home.chat(service);
  service.toVoiceNote = async (bytes) => Buffer.concat([Buffer.from("ogg:"), bytes]);
  const { file } = await service.saveVoiceNote({ data: Buffer.from("hello").toString("base64"), durationMs: 2100 });
  assert.deepEqual([file.kind, file.mimeType, file.durationMs], ["voice", "audio/ogg; codecs=opus", 2100]);
  assert.equal((await service.saveDraft(ann.id, "", null, [file])).success, true);
  assert.equal(home.wa.sent.length, 0, "recording sends nothing");
  await home.crash(service);
  service = await home.start();
  const draft = await service.getDraft(ann.id);
  assert.deepEqual(draft.attachments, [file]);
  assert.deepEqual(await service.discardVoiceNote({ blobId: file.blobId }), { success: true, deleted: false }, "a draft has it");
  await service.sendMessage({ conversationId: ann.id, media: draft.attachments, draftRevision: draft.revision });
  await until(() => home.wa.sent.length === 1);
  const [sent] = home.wa.sent;
  assert.deepEqual([sent.kind, sent.type, sent.mimetype, sent.conversationId, String(await readFile(sent.filePath))], ["media", "voice", "audio/ogg; codecs=opus", ANN, "ogg:hello"]);
  assert.equal(await service.getDraft(ann.id), null);
  assert.equal((await service.discardVoiceNote({ blobId: file.blobId })).deleted, false, "a sent message has it");
}));

test("V2/V4: thrown away means deleted; what can't be saved is said", () => withChat(async (home) => {
  const service = await home.start();
  service.toVoiceNote = async (bytes) => bytes;
  const data = Buffer.from("same").toString("base64");
  const [one, two] = [await service.saveVoiceNote({ data }), await service.saveVoiceNote({ data })];
  const file = await pathOf(service, one.file.blobId);
  assert.equal((await service.discardVoiceNote({ blobId: one.file.blobId })).deleted, true);
  assert.equal(await there(file), true, "the other recording has the same content");
  await service.discardVoiceNote({ blobId: two.file.blobId });
  assert.equal(await there(file), false);
  assert.equal((await service.saveVoiceNote({ data: "" })).code, "EMPTY_RECORDING");
  service.toVoiceNote = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  const refused = await service.saveVoiceNote({ data });
  assert.deepEqual([refused.success, refused.code], [false, "NOT_STORED"]);
  assert.doesNotMatch(refused.error, /ENOSPC|full/u);
}));

const run = promisify(execFile), hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);
test("V1: what a page records becomes Opus in Ogg", { skip: !hasFfmpeg && "no ffmpeg here" }, () => withChat(async (home) => {
  const service = await home.start(), webm = path.join(home.dir, "in.webm");
  await run("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "libopus", webm]);
  const { file } = await service.saveVoiceNote({ data: (await readFile(webm)).toString("base64"), durationMs: 1000 });
  const bytes = await readFile(await pathOf(service, file.blobId));
  assert.equal(String(bytes.subarray(0, 4)), "OggS"); assert.ok(bytes.includes("OpusHead"));
}));

const ID = "11111111-1111-4111-8111-111111111111", b64 = (text) => Buffer.from(text).toString("base64");
const recordings = (home) => readdir(path.join(home.dir, "recordings")).catch(() => []);
const said = async (service, id) => { const [file] = (await service.getDraft(id))?.attachments || []; return file && String(await readFile(await pathOf(service, file.blobId))); };

test("V5: what was recorded before a crash is offered again in its chat, once, with a notice; nothing is sent", () => withChat(async (home) => {
  let service = await home.start();
  const ann = await home.chat(service);
  await service.saveDraft(ann.id, "typed");
  const keep = (from, text, durationMs) => service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from, durationMs, data: b64(text) });
  await keep(0, "one ", 5000); await keep(5, "tw", 7000); await keep(5, "two ", 10_000); await keep(100, "three", 15_000);
  await home.crash(service);
  service = await home.start(); service.toVoiceNote = async (bytes) => bytes;
  await service.takeBackRecordings({ notify: true });
  assert.equal((await service.getDraft(ann.id)).attachments.length, 0, "perhaps the page is still recording");
  service.voiceQuietMs = 0;
  await service.takeBackRecordings({ conversationId: "another" });
  assert.equal((await recordings(home)).length, 1);
  await Promise.all([service.takeBackRecordings({ notify: true }), service.takeBackRecordings({ notify: true })]);
  const draft = await service.getDraft(ann.id);
  assert.deepEqual([draft.text, draft.attachments.length, draft.attachments[0].kind, draft.attachments[0].cutOff, draft.attachments[0].durationMs], ["typed", 1, "voice", true, 15_000]);
  assert.equal(await said(service, ann.id), "one two three");
  assert.deepEqual([(await recordings(home)).length, home.notices.length, home.notices[0].data.conversationId, home.wa.sent.length], [0, 1, ann.id, 0]);
  await service.takeBackRecordings({ notify: true });
  assert.equal(home.notices.length, 1);
}));

test("V5: a finished recording comes back only when the message box did not get it", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  service.toVoiceNote = async (bytes) => bytes; service.voiceQuietMs = 0;
  const record = async () => { await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 0, durationMs: 5000, data: b64("piece") }); return (await service.saveVoiceNote({ data: b64("whole"), durationMs: 6000, recordingId: ID })).file; };
  await record(); // the page went away before its draft was saved
  await service.takeBackRecordings();
  assert.equal(await said(service, ann.id), "whole");
  await service.sendMessage({ conversationId: ann.id, media: (await service.getDraft(ann.id)).attachments, draftRevision: (await service.getDraft(ann.id)).revision });
  const [sent] = (await service.storage.getMessages(ann.id, { limit: 5 }))[0].parts;
  await service.voicePieces.keep({ id: ID, conversationId: ann.id, from: 0, durationMs: 1, data: Buffer.from("piece") });
  await service.voicePieces.finished(ID, { blobId: sent.blobId, kind: "voice" });
  await service.takeBackRecordings();
  assert.deepEqual([await service.getDraft(ann.id), await recordings(home)], [null, []], "it was sent");
  const thrown = await record();
  await service.discardVoiceNote({ blobId: thrown.blobId });
  await service.takeBackRecordings();
  assert.deepEqual([await service.getDraft(ann.id), await recordings(home)], [null, []], "it was thrown away");
  await record(); await service.discardVoiceNote({ recordingId: ID });
  assert.deepEqual(await recordings(home), []);
}));

test("V5: a recording is quiet for no time, never for less, whatever fraction its file's time has", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 0, durationMs: 5000, data: b64("piece") });
  const soon = new Date(Date.now() + 60_000);
  await utimes(path.join(home.dir, "recordings", ID), soon, soon);
  assert.equal((await service.voicePieces.left())[0].quietMs, 0);
}));

test("V5: a recording that went on after it was offered is offered whole, once", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  service.toVoiceNote = async (bytes) => bytes; service.voiceQuietMs = 0;
  const keep = (from, text) => service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from, durationMs: 5000 + from, data: b64(text) });
  const files = async () => (await service.getDraft(ann.id)).attachments;
  await keep(0, "one "); await service.takeBackRecordings(); // the computer slept in the middle
  const [first] = await files(), old = await pathOf(service, first.blobId);
  assert.deepEqual(await keep(5, "two"), { success: false, fromStart: true }, "a rest alone can't be played");
  assert.deepEqual(await recordings(home), []);
  await keep(0, "one two"); await service.takeBackRecordings();
  assert.deepEqual([(await files()).length, await said(service, ann.id), await there(old)], [1, "one two", false]);
  // The page has put the whole one into the box: nothing cut off comes beside it.
  const cut = await pathOf(service, (await files())[0].blobId);
  const { file } = await service.saveVoiceNote({ data: b64("one two three"), durationMs: 9000, recordingId: ID });
  await service.saveDraft(ann.id, "", null, [file], (await service.getDraft(ann.id)).revision);
  assert.equal(await there(cut), false);
  await keep(0, "one two"); await service.takeBackRecordings();
  assert.deepEqual([(await files()).length, await said(service, ann.id)], [1, "one two three"]);
}));

test("V5: a recording with a time ahead of the clock counts as just written, not as younger than nothing", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  service.toVoiceNote = async (bytes) => bytes; service.voiceQuietMs = 0;
  await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 0, durationMs: 5000, data: b64("piece") });
  const ahead = Date.now() / 1000 + 60;
  await utimes(path.join(home.dir, "recordings", ID), ahead, ahead);
  await service.takeBackRecordings();
  assert.equal(await said(service, ann.id), "piece");
}));

test("V5: a recording that can't be read yet is kept and tried again", () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service);
  service.voiceQuietMs = 0;
  await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 0, durationMs: 5000, data: b64("piece") });
  service.toVoiceNote = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  await service.takeBackRecordings();
  assert.deepEqual([await service.getDraft(ann.id), (await recordings(home)).length], [null, 1]);
  service.toVoiceNote = async (bytes) => bytes;
  await service.takeBackRecordings();
  assert.equal(await said(service, ann.id), "piece");
}));

test("V5: a recording cut off in the middle can be read", { skip: !hasFfmpeg && "no ffmpeg here" }, () => withChat(async (home) => {
  const service = await home.start(), ann = await home.chat(service), webm = path.join(home.dir, "in.webm");
  await run("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=8", "-c:a", "libopus", "-cluster_time_limit", "1000", webm]);
  const bytes = await readFile(webm), cut = bytes.subarray(0, Math.floor(bytes.length * 0.6)), half = Math.floor(cut.length / 2);
  await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 0, durationMs: 2500, data: cut.subarray(0, half).toString("base64") });
  await service.keepVoicePiece({ recordingId: ID, conversationId: ann.id, from: 3, durationMs: 4800, data: cut.subarray(half).toString("base64") });
  service.voiceQuietMs = 0; await service.takeBackRecordings();
  const [file] = (await service.getDraft(ann.id)).attachments;
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", await pathOf(service, file.blobId)]);
  assert.ok(Number(stdout) > 3.5 && Number(stdout) < 6, stdout);
}));
