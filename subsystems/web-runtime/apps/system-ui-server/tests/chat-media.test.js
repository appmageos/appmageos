// Chat usage.md, "Behaviour > Photos, videos, voice notes and files" (M1, M2). Found 2026-12-22: the app called a method
// it did not have, so an older file never opened, and a voice note was not looked for.
import test from "node:test";
import assert from "node:assert/strict";
import { withChat } from "./helpers/chat-service.js";

async function withFile(home, kind = "voice_note") {
  const service = await home.start(), ann = await home.chat(service);
  await service.storage.saveMessage({ id: "m1", conversationId: ann.id, providerMessageId: "P1", isFromSelf: false, sentAt: new Date().toISOString() }, [{ kind, mediaState: "metadata_only", metadata: {} }]);
  return service;
}

test("M1: the file is fetched once at a time, stored and shown", () => withChat(async (home) => {
  const service = await withFile(home); let asked = 0;
  home.wa.media = async () => { asked += 1; return { filePath: await home.file("v.ogg"), mimeType: "audio/ogg", fileName: "v.ogg", size: 5 }; };
  const [a] = await Promise.all([service.requestMessageMedia("m1"), service.requestMessageMedia("m1")]);
  assert.deepEqual([a.fetched, asked], [true, 1]);
  assert.ok((await service.getMessage("m1")).parts[0].blobId);
}));

test("M2: offline, gone, failed and no answer each say so", () => withChat(async (home) => {
  const service = await withFile(home, "image"); service.mediaDeadlineMs = 30;
  const code = async (media) => { home.wa.media = media; const r = await service.requestMessageMedia("m1"); assert.ok(r.fetched || r.error); return r.code; };
  const fails = (message, more = {}) => async () => { throw Object.assign(new Error(message), more); };
  assert.equal(await code(fails("WhatsApp bridge not connected")), "OFFLINE");
  assert.equal(await code(fails("Message media is not available in the current WhatsApp cache")), "GONE");
  assert.equal(await code(fails("Gone", { status: 410 })), "GONE");
  assert.equal(await code(fails("socket hang up")), "FAILED");
  assert.equal(await code(() => new Promise(() => {})), "FAILED");
}));

test("M2: what WhatsApp says later about a file is shown at that file, of that account only", () => withChat(async (home) => {
  const service = await withFile(home, "image");
  const part = async () => (await service.getMessage("m1")).parts[0];
  await service.handleMessageMediaUpdated("wa_other", { providerMessageId: "P1", error: { output: { statusCode: 410 } } });
  assert.equal((await part()).mediaState, "metadata_only");
  await service.handleMessageMediaUpdated("wa_1", { providerMessageId: "P1", error: { output: { statusCode: 500 } } });
  assert.deepEqual([(await part()).mediaState, (await part()).lastErrorCode], ["retry_wait", "FAILED"]);
  await service.handleMessageMediaUpdated("wa_1", { providerMessageId: "P1", error: { output: { statusCode: 410 } } });
  assert.deepEqual([(await part()).mediaState, (await part()).lastErrorCode], ["expired", "GONE"]);
}));
