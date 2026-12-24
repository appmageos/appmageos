// Calls of installed apps that name a file for another service: a mail or a message gets the content of the file that was
// approved, and a name that is given on (to an app, the clipboard, a playlist) is that file's real place.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import MediaRpc from "../../media/src/server/rpc/MediaRpc.js";
import { accountProviderRegistry } from "../src/server/accounts/AccountProviderRegistry.js";
import { VirtualArchiveStore } from "../src/server/helpers/virtual-archive.js";
import { ChatBlobStore } from "../src/server/chat/ChatBlobStore.js";
import { realPlace, withApprovedPlaces } from "../src/server/permissions/ApprovedPlaces.js";
import ChatRpc from "../src/server/rpc/ChatRpc.js";
import ClipboardRpc from "../src/server/rpc/ClipboardRpc.js";
import DesktopAppRegistryRpc from "../src/server/rpc/DesktopAppRegistryRpc.js";
import MailRpc from "../src/server/rpc/MailRpc.js";
import ClipboardService from "../src/server/services/ClipboardService.js";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import FileManagerService from "../src/server/services/FileManagerService.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";

const REPO = path.resolve(import.meta.dir, "../../../../..");
process.env.APPMAGE_TEST_ENV = "1";
const OWN = "the app's text", SECRET = "a private text";
const log = { info() {}, warn() {}, error() {}, debug() {} };
let root, sub, outside, file, oldHome, getProvider; const { homedir } = os;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-handed-")));
  sub = path.join(root, "own/sub"); outside = path.join(root, "private"); file = path.join(sub, "f.png");
  for (const [folder, text] of [[sub, OWN], [outside, SECRET]]) { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, "f.png"), text); }
  oldHome = process.env.HOME; process.env.HOME = root; os.homedir = () => root; getProvider = accountProviderRegistry.getProvider;
});
afterEach(() => { process.env.HOME = oldHome; os.homedir = homedir; accountProviderRegistry.getProvider = getProvider; fs.rmSync(root, { recursive: true, force: true }); });

const rpcOf = (Rpc, service) => Object.assign(Object.create(Rpc.prototype), { log, appServer: { getService: async () => service } });
const statement = { run: async () => {}, get: async () => null, all: async () => [] };
function mail() {
  const seen = [];
  accountProviderRegistry.getProvider = () => ({ sendMessage: async (_creds, draft) => { seen.push(draft); return {}; } });
  const service = Object.assign(Object.create(UnifiedMailService.prototype), { log, appServer: {}, _autoHarvestContact() {},
    userAccountService: { getAccount: () => ({ id: "a", providerId: "p", user: "me@example.com", label: "Me" }), getCredentials: async () => ({}), listAccounts: () => [] },
    storage: { resolveThreadId: async () => "t", upsertMessage: async (message) => { seen.push(message); return { id: "m", ...message }; }, sqliteDb: { prepare: () => statement } } });
  return { rpc: rpcOf(MailRpc, service), seen };
}
function chat() {
  const seen = [], blobStore = new ChatBlobStore(path.join(root, "chat"));
  const service = Object.assign(Object.create(UnifiedChatService.prototype), { log, appServer: { getService: async () => null }, blobStore, mutationEngine: null,
    storage: { getConversation: async () => ({ id: "c", sourceId: "x" }), getSources: async () => [], upsertBlob: async () => {}, saveMessage: async (message, parts) => ({ ...message, parts }),
      enqueueOutbox: async (entry) => { seen.push(entry.payload); }, saveDraft: async (...draft) => { if (draft[3]?.length) seen.push({ media: draft[3] }); } } });
  return { rpc: rpcOf(ChatRpc, service), seen };
}
const registry = () => { const seen = []; const note = (name) => { seen.push({ filePath: name }); return { ok: true }; };
  return { seen, rpc: rpcOf(DesktopAppRegistryRpc, { openFile: async (name) => note(name), getAssociationsForFile: async (name) => note(name), launchApp: async (_id, options) => note(options.filePath) }) }; };
const clipboard = () => { const seen = []; const service = new ClipboardService({}, {}); service.log = log; service.env = () => ({}); service.types = async () => [];
  service.runner = async (command, args, { input } = {}) => { if (command === "wl-copy") seen.push({ text: Buffer.from(input).toString() }); return { code: 0, stdout: Buffer.alloc(0), stderr: "" }; };
  return { seen, rpc: rpcOf(ClipboardRpc, service) }; };
const playlist = () => { const seen = []; return { seen, rpc: rpcOf(MediaRpc, { playlists: { addItem: async (item) => { seen.push(item); return item; } } }) }; };

const message = { accountId: "a", to: ["you@example.com"], subject: "Hello", bodyText: "x" };
// "Class.method" -> [set-up, call, what the service got, when nothing was swapped]
const TRIED = {
  "ChatRpc.sendMessage": [chat, (rpc) => rpc.sendMessage({ conversationId: "c", media: [{ filePath: file, mimeType: "image/png" }] }), ([sent]) => { expect(fs.readFileSync(sent.media[0].filePath, "utf8")).toBe(OWN); expect(sent.media[0].filename).toBe("f.png"); }],
  "ChatRpc.sendMessage (with a stored attachment's id)": [chat, (rpc) => rpc.sendMessage({ conversationId: "c", media: [{ filePath: file, path: file, blobId: "known", mimeType: "image/png" }] }), ([sent]) => { expect(sent.media[0].filePath).not.toBe(file); expect(sent.media[0].path).toBeUndefined(); expect(sent.media[0].blobId).not.toBe("known"); expect(fs.readFileSync(sent.media[0].filePath, "utf8")).toBe(OWN); }],
  "ChatRpc.saveDraft": [chat, (rpc) => rpc.saveDraft({ conversationId: "c", text: "x", attachments: [{ filePath: file }, { path: file }] }), ([draft]) => { for (const item of draft.media) { expect(item).toMatchObject({ filename: "f.png", path: undefined }); expect(item.filePath).not.toBe(file); expect(fs.readFileSync(item.filePath, "utf8")).toBe(OWN); } }],
  "ClipboardRpc.write": [clipboard, (rpc) => rpc.write({ imagePath: file }), ([copied]) => expect(copied.text).toBe(OWN)],
  "ClipboardRpc.write (files)": [clipboard, (rpc) => rpc.write({ filePaths: [file] }), ([copied]) => expect(copied.text.trim()).toBe(`file://${file}`)],
  "DesktopAppRegistryRpc.getAssociationsForFile": [registry, (rpc) => rpc.getAssociationsForFile({ filePath: file }), ([got]) => expect(got.filePath).toBe(file)],
  "DesktopAppRegistryRpc.launchApp": [registry, (rpc) => rpc.launchApp({ app: "org.appmage.Photos", filePath: file }, {}), ([got]) => expect(got.filePath).toBe(file)],
  "DesktopAppRegistryRpc.openFile": [registry, (rpc) => rpc.openFile({ filePath: file }, {}), ([got]) => expect(got.filePath).toBe(file)],
  "MailRpc.sendMail": [mail, (rpc) => rpc.sendMail({ ...message, attachments: [{ path: file }] }), (seen) => expect(Buffer.from(seen.find((item) => item.attachments?.[0]?.dataBase64).attachments[0].dataBase64, "base64").toString()).toBe(OWN)],
  "MailRpc.saveDraft": [mail, (rpc) => rpc.saveDraft({ ...message, attachments: [{ path: file }] }), (seen) => expect(seen[0].subject).toBe("Hello")],
  "MediaRpc.addPlaylistItem (file address)": [playlist, (rpc) => rpc.addPlaylistItem({ playlistId: "p", title: "x", sourceUri: `file://${file}` }), ([item]) => expect(item.sourceUri).toBe(`file://${file}`)],
  "MediaRpc.addPlaylistItem": [playlist, (rpc) => rpc.addPlaylistItem({ playlistId: "p", title: "x", sourceUri: file, artworkUri: "https://example.com/a.png" }), ([item]) => expect(item).toMatchObject({ sourceUri: file, artworkUri: "https://example.com/a.png" })],
};
export const triedMethods = [...new Set(Object.keys(TRIED).map((name) => name.split(" ")[0]))].sort();

/** As the router does it after the gate approved `file`. */
async function call([setUp, run], change = () => {}) {
  const { rpc, seen } = setUp(), target = await realPlace(file);
  change();
  const result = await withApprovedPlaces(new Map([[file, { target, entry: target, entryAllowed: true }]]), () => run(rpc)).catch((error) => ({ code: error.code }));
  return { seen, result };
}
/** Everything a service got: texts as they are, base64 opened, and what the names lead to. */
const reached = (value) => (typeof value === "string"
  ? [value, Buffer.from(value, "base64").toString(), ...value.split(/\s+/u).map((word) => word.replace(/^file:\/\//u, "")).filter((word) => word.startsWith("/") && fs.existsSync(word)).map((word) => fs.readFileSync(word, "utf8"))]
  : value && typeof value === "object" ? Object.values(value).flatMap(reached) : []);

for (const [name, tried] of Object.entries(TRIED)) {
  test(`${name}: the service gets the file that was approved`, async () => { const { seen, result } = await call(tried); expect([undefined, "NOT_CONFIRMED"]).toContain(result?.code); tried[2](seen); });
  for (const [what, swap] of [["its folder", () => { fs.renameSync(sub, `${sub}-away`); fs.symlinkSync(outside, sub); }], ["the file", () => { fs.unlinkSync(file); fs.symlinkSync(path.join(outside, "f.png"), file); }]]) {
    test(`${name}: ${what} is swapped for a link after the permission: nothing outside is given on`, async () => {
      const { seen } = await call(tried, swap);
      expect(reached(seen).filter((text) => text.includes(SECRET))).toEqual([]);
    });
  }
}

test("what a message or a draft will send stays the approved file when the folder is swapped after the call", async () => {
  for (const name of ["ChatRpc.sendMessage", "ChatRpc.sendMessage (with a stored attachment's id)", "ChatRpc.saveDraft"]) {
    const { seen } = await call(TRIED[name]);
    fs.renameSync(sub, `${sub}-away`); fs.symlinkSync(outside, sub);
    for (const item of seen[0].media) expect([name, fs.readFileSync(item.filePath, "utf8")]).toEqual([name, OWN]);
    fs.unlinkSync(sub); fs.renameSync(`${sub}-away`, sub);
  }
});

test("with only a stored attachment's id, the path comes from the store", async () => {
  const { rpc, seen } = chat(), service = await rpc.service(); service.storage.getBlob = async (id) => ({ id, storagePath: `/store/${id}` });
  await withApprovedPlaces(new Map(), () => rpc.sendMessage({ conversationId: "c", media: [{ blobId: "known", path: "/etc/hostname", mimeType: "image/png" }] }));
  expect(seen[0].media[0]).toMatchObject({ blobId: "known", filePath: "/store/known", path: undefined });
});

test("a name that goes through a link is given on as the place it leads to; a file that was not approved is refused", async () => {
  fs.symlinkSync(sub, path.join(root, "own/short")); file = path.join(root, "own/short/f.png");
  const { seen } = await call(TRIED["DesktopAppRegistryRpc.openFile"]); expect(seen).toEqual([{ filePath: path.join(sub, "f.png") }]);
  const { rpc } = registry();
  await expect(withApprovedPlaces(new Map(), () => rpc.openFile({ filePath: path.join(outside, "f.png") }, {}))).rejects.toMatchObject({ code: "PLACE_NOT_APPROVED" });
  expect(await rpc.openFile({ filePath: file }, {})).toEqual({ ok: true }); // the person's own call
});

test("a file inside an archive still opens for an installed app, and its type is read", async () => {
  fs.writeFileSync(path.join(sub, "note"), "plain words"); spawnSync("tar", ["-czf", path.join(sub, "a.tar.gz"), "-C", sub, "note"]);
  const files = new FileManagerService({ io: {} }, {}); files.log = log; files.virtualArchives = new VirtualArchiveStore({ cacheRoot: path.join(root, "cache"), helperPath: path.join(REPO, "mkosi.extra/usr/lib/appmage/appmage-archive-entry.py") }); const launched = [];
  const service = Object.assign(Object.create(DesktopAppRegistryService.prototype), { log, identity: { getCurrentUser: () => ({ home: root }) }, appServer: { getService: async () => files },
    fileHandlers: async (type) => ({ defaultAppId: "org.appmage.TextEditor", type }), launchApp: async (_id, { filePath }) => { launched.push(fs.readFileSync(filePath, "utf8")); return { ok: true }; } });
  const inner = path.join(sub, "a.tar.gz/note"), target = await realPlace(inner);
  const result = await withApprovedPlaces(new Map([[inner, { target, entry: target, entryAllowed: true }]]), () => rpcOf(DesktopAppRegistryRpc, service).openFile({ filePath: inner }, {})).catch((error) => error);
  expect(result).toEqual({ ok: true }); expect(launched).toEqual(["plain words"]);
});

test("every call of an installed app that names a file for another service is tried here", () => {
  const { methods } = JSON.parse(fs.readFileSync(path.join(REPO, "project/agent-contracts/generated/catalogue.json"), "utf8")).sources.rpc;
  const named = methods.filter((method) => method.permission !== "system-only" && Object.values(method.paths || {}).some((mode) => mode !== "none"));
  // Files' own calls are tried in files-approved-places.test.js; FileIndexRpc.search looks in the index and opens nothing by name.
  expect(named.length).toBeGreaterThan(20);
  const open = named.filter((method) => method.class !== "FileManagerRpc" && method.id !== "FileIndexRpc.search").map((method) => method.id).sort();
  expect(open).toEqual(triedMethods);
});
