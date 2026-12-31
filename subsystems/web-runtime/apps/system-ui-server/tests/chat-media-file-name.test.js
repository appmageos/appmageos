// A received file is served by its plain name, and only from Chat's media folder: no way up, no other folder and no
// link leads out of it.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";

test("a chat picture is found by a plain name inside the media folder only", async (t) => {
  const data = await mkdtemp(path.join(os.tmpdir(), "chat-media-name-"));
  const before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = data;
  const routes = new Map();
  const service = new UnifiedChatService({ getService: () => null, io: { emit() {}, on() {}, off() {} }, getFileServer: () => ({ registerHandler: (route, _record, handler) => routes.set(route, handler) }) });
  t.after(async () => {
    await service.destroy?.();
    if (before === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = before;
    await rm(data, { recursive: true, force: true });
  });
  await service.initialize();
  const chat = path.join(data, "appmage", "chat"), media = path.join(chat, "media");
  await mkdir(path.join(media, "folder"), { recursive: true });
  await writeFile(path.join(media, "photo.jpg"), "picture");
  await writeFile(path.join(media, "folder", "deep.jpg"), "deep");
  await writeFile(path.join(chat, "beside.txt"), "not a picture");
  await symlink("photo.jpg", path.join(media, "same.jpg"));
  await symlink(path.join(chat, "beside.txt"), path.join(media, "out.jpg"));
  const get = async (filename) => {
    let sent = null;
    const res = { set() { return res; }, sendFile: (file) => { sent = file; }, status: (code) => ({ send: () => { sent = code; } }) };
    await routes.get("/api/chat/media/:filename")({ params: { filename } }, res);
    return sent;
  };
  assert.equal(await get("photo.jpg"), path.join(media, "photo.jpg"));
  for (const name of ["../beside.txt", "..", ".", "", undefined, "folder", "folder/deep.jpg", "/etc/hostname", "out.jpg", "photo.jpg\0", "missing.jpg", "x".repeat(5000)]) {
    assert.ok([400, 404].includes(await get(name)), String(name).slice(0, 30));
  }
  assert.equal(await get("same.jpg"), path.join(media, "photo.jpg"));
});
