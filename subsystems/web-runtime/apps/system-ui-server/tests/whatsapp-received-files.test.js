// A received file gets a name of our own in the media folder, never one made of what its sender chose (the message id,
// the type, the document's name). The bridge runs with a stand-in for WhatsApp; no account, no network.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WhatsAppBridgeEngine } from "../../whatsapp-bridge/src/bridge-server.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";

const CHAT = "15550001111@s.whatsapp.net", OTHER = "15550002222@s.whatsapp.net", GROUP = "123-456@g.us";
let root, engine, media, received, listeners, bytes;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wa-files-")));
  media = path.join(root, "chat/media"); received = []; bytes = Buffer.from("picture");
  for (const dir of [media, path.join(root, "state"), path.join(root, "chat/kept")]) fs.mkdirSync(dir, { recursive: true });
  engine = new WhatsAppBridgeEngine({ accountId: "account-1", stateDir: path.join(root, "state") });
  engine.mediaDir = media;
  engine.on("message-received", (message) => received.push(message));
  const socket = { user: { id: "15559990000@s.whatsapp.net" }, ev: { process: (run) => { listeners = run; }, on() {} }, ws: { on() {} }, end() {} };
  engine.baileysModule = { makeWASocket: () => socket, useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }), fetchLatestBaileysVersion: async () => null,
    DisconnectReason: {}, downloadMediaMessage: async () => bytes };
  await engine._startBaileysSession();
  engine.status = "connected";
});
afterEach(() => { for (const name of Object.keys(engine)) if (/Timer$/u.test(name)) clearTimeout(engine[name]); fs.rmSync(root, { recursive: true, force: true }); });

const picture = (id, more = {}, image = {}) => ({ key: { remoteJid: CHAT, fromMe: false, id, ...more }, messageTimestamp: 1796800551, message: { imageMessage: { mimetype: "image/jpeg", ...image } } });
/** Everything below the test's folder, so a file that landed elsewhere shows. */
const files = (dir = root) => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => !entry.isDirectory() && !entry.parentPath.endsWith("/state")).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name))).sort();
const IDS = ["../kept/x", "../../outside", "/tmp/appmage-never-there/x", "a/b", "..", ".hidden", "x".repeat(5000), "nul\0byte", "line\nbreak", "தமிழ்", ""];

describe("whatever id the sender chose, the file stays directly in the media folder", () => {
  for (const id of IDS) {
    const name = JSON.stringify(id.slice(0, 30));
    test(`a new message ${name}`, async () => {
      await engine._processIncomingMessage(picture(id), { eagerMedia: true });
      const [message] = received;
      expect(path.dirname(message.mediaPath)).toBe(media);
      expect(path.basename(message.mediaPath)).toMatch(/^media_[0-9a-f]{64}\.jpg$/u);
      expect(fs.readFileSync(message.mediaPath, "utf8")).toBe("picture");
      expect(message.id).toBe(id); // the sender's id stays, as a value
      expect(files()).toEqual([`chat/media/${path.basename(message.mediaPath)}`]);
    });
    test(`the preview of an older message ${name}`, async () => {
      await engine._processIncomingMessage(picture(id, {}, { jpegThumbnail: Buffer.from("small") }), { eagerMedia: false, isHistory: true });
      expect(path.dirname(received[0].thumbnailPath)).toBe(media);
      expect(files()).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, files()[0]), "utf8")).toBe("small");
    });
    test(`a file asked for later ${name}`, async () => {
      engine.providerStore = { getRawMessage: () => picture(id) };
      const got = await engine.downloadMessageMedia({ providerMessageId: id, conversationId: CHAT });
      expect(path.dirname(got.filePath)).toBe(media);
      expect(files()).toEqual([`chat/media/${path.basename(got.filePath)}`]);
    });
  }
});

test("the ending comes from our list, not from the type the sender wrote", async () => {
  const endings = [];
  for (const mimetype of ["image/png", "IMAGE/JPEG; x=y", "image/x/../../kept/y", "image/svg+xml", "text/html", "constructor", "image/"]) {
    bytes = Buffer.from(mimetype);
    await engine._processIncomingMessage(picture(`id-${mimetype.length}`, {}, { mimetype }), { eagerMedia: true });
    endings.push(path.extname(received.at(-1).mediaPath));
  }
  expect(endings).toEqual([".png", ".jpg", ".bin", ".bin", ".bin", ".bin", ".bin"]);
  expect(files().every((file) => path.dirname(file) === "chat/media")).toBe(true);
});

test("two chats, and two senders of a group, with the same message id have a file each", async () => {
  const keys = [{}, { remoteJid: OTHER }, { remoteJid: GROUP, participant: CHAT }, { remoteJid: GROUP, participant: OTHER }];
  for (const [i, key] of keys.entries()) { bytes = Buffer.from(`file ${i}`); await engine._processIncomingMessage(picture("SAME", key), { eagerMedia: true }); }
  expect(received.map((message) => fs.readFileSync(message.mediaPath, "utf8"))).toEqual(["file 0", "file 1", "file 2", "file 3"]);
  // Asked for again, the same message keeps its place.
  engine.providerStore = { getRawMessage: () => picture("SAME", keys[1]) };
  expect((await engine.downloadMessageMedia({ providerMessageId: "SAME" })).filePath).toBe(received[1].mediaPath);
});

test("a link in the media folder is replaced, never followed", async () => {
  await engine._processIncomingMessage(picture("A"), { eagerMedia: true });
  const { mediaPath } = received[0], kept = path.join(root, "chat/kept/own.txt");
  fs.writeFileSync(kept, "own"); fs.unlinkSync(mediaPath); fs.symlinkSync(kept, mediaPath);
  await engine._processIncomingMessage(picture("A"), { eagerMedia: true });
  expect([fs.readFileSync(kept, "utf8"), fs.lstatSync(mediaPath).isSymbolicLink(), fs.readFileSync(mediaPath, "utf8")]).toEqual(["own", false, "picture"]);
});

test("a profile picture has a name of our own too", async () => {
  const { fetch } = globalThis;
  globalThis.fetch = async () => new Response(Buffer.from("face"), { headers: { "content-type": "image/png" } });
  try { expect(await engine._cacheProfilePicture("../../x@s.whatsapp.net", "https://example.com/a")).toMatch(/^\/api\/chat\/media\/profile_[0-9a-f]{64}\.png$/u); } finally { globalThis.fetch = fetch; }
  expect(files()).toHaveLength(1);
});

test("a stored attachment's ending is a plain one, and the chat keeps the document's own name", async () => {
  const store = new ChatBlobStore({ baseDir: path.join(root, "chat") });
  await store.init();
  const names = {};
  for (const originalFilename of ["Report.pdf", "a.b/../../x", "x.a b", "x.pdf\n", `x.${"y".repeat(400)}`, "notes", "..", "அறிக்கை.pdf"]) {
    const blob = await store.storeBlob(Buffer.from(originalFilename), { originalFilename });
    expect(path.relative(store.blobsDir, blob.storagePath)).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{64}(?:\.[a-z]+)?$/iu);
    expect(blob.originalFilename).toBe(originalFilename);
    names[originalFilename] = path.extname(blob.storagePath);
  }
  expect([names["Report.pdf"], names["அறிக்கை.pdf"], names["x.a b"], names["x.pdf\n"]]).toEqual([".pdf", ".pdf", "", ""]);
});

test("the same content stored many times at once is one file, and nothing half written stays", async () => {
  const store = new ChatBlobStore({ baseDir: path.join(root, "chat") });
  await store.init();
  const blobs = await Promise.all(Array.from({ length: 8 }, () => store.storeBlob(Buffer.alloc(200000, 7), { originalFilename: "a.pdf" })));
  expect(new Set(blobs.map((blob) => blob.storagePath)).size).toBe(1);
  expect(fs.readdirSync(path.dirname(blobs[0].storagePath))).toEqual([path.basename(blobs[0].storagePath)]);
  expect(fs.statSync(blobs[0].storagePath).size).toBe(200000);
});
