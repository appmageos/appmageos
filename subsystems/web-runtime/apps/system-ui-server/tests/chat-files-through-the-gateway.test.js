// A sent file, a recording and a preview are asked for by their id. The way a page takes: gateway, the session's socket,
// Chat's own route, the stored file. (The gateway once looked for a file named like the id, and there is none.)
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ANN, chatHome } from "./helpers/chat-service.js";
import { GatewayServer } from "../../user-session-server/src/gateway/GatewayServer.js";
import { proxyUnix } from "../../user-session-server/src/gateway/Proxy.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { SessionServer } from "../../user-session-server/src/session/SessionServer.js";

const uid = process.getuid(), person = { uid: String(uid), userId: `unix:${uid}`, user: "ada", appId: "user-session-server", permissions: ["*"] };
// Who asks, as the gateway tells the session (session/main.js reads the same headers).
const authenticate = async ({ headers }) => ({ userId: headers.get("x-appmage-user-id"), osUser: { uid, roles: [headers.get("x-appmage-user") === "greeter" ? "os:greeter" : "os:user"] },
  appId: headers.get("x-appmage-app-id"), ...(headers.get("x-appmage-trust") ? { trust: headers.get("x-appmage-trust") } : {}), permissions: [] });
const WAV = Buffer.concat([Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "), Buffer.alloc(200, 7)]);
let root, home, chat, listener, socket, caller = person;
const stored = new Map();
const get = (pathname, headers = {}) => gateway.fetch(new Request(`http://localhost:7070${pathname}`, { headers }), null);
let gateway;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-files-"));
  socket = path.join(root, "session.sock");
  home = await chatHome();
  chat = await home.start();
  for (const [name, bytes] of [["voice.wav", WAV], ["page.html", Buffer.from("<script>alert(1)</script>")], ["drawing.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')]]) {
    const blob = await chat.blobStore.storeBlob(bytes, { originalFilename: name });
    await chat.storage.upsertBlob(blob);
    stored.set(name, blob.id); stored.set(blob.id, blob);
  }
  const session = new SessionServer({ registry: new ServiceRegistry(), logger: { error() {}, warn() {}, info() {} }, authenticate });
  chat._serveFiles(session.appServer.getFileServer());
  listener = Bun.serve({ unix: socket, fetch: (request) => session.fetch(request) });
  gateway = new GatewayServer({ coreAssets: root, loginAssets: root, registry: { list: () => [] }, sessions: { resolve: async () => ({ ...caller, socket }) }, proxy: proxyUnix });
});
afterAll(async () => { listener?.stop(true); await home?.close(); await fs.rm(root, { recursive: true, force: true }); });

test("a recording arrives whole and in parts, as data with the type of its bytes", async () => {
  const whole = await get(`/api/blobs/${stored.get("voice.wav")}`);
  expect(whole.status).toBe(200);
  expect(whole.headers.get("content-type")).toBe("audio/wav");
  expect(whole.headers.get("content-security-policy")).toStartWith("sandbox");
  expect(whole.headers.get("cache-control")).toStartWith("private");
  expect(Buffer.from(await whole.arrayBuffer())).toEqual(WAV);
  const part = await get(`/api/blobs/${stored.get("voice.wav")}`, { range: "bytes=4-9" });
  expect([part.status, part.headers.get("content-range")]).toEqual([206, `bytes 4-9/${WAV.length}`]);
  expect(Buffer.from(await part.arrayBuffer())).toEqual(WAV.subarray(4, 10));
});

test("a picture somebody sent is seen under the id its message holds", async () => {
  await home.chat(chat);
  const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(64, 5)]);
  const message = await chat.ingestRawChat("wa_1", { id: "PIC", providerMessageId: "PIC", conversationId: ANN, senderId: ANN, isFromSelf: false, mediaType: "image", mimetype: "image/png",
    fileName: "sea.png", mediaPath: await home.file("received.png", PNG), timestamp: new Date().toISOString() });
  const [part] = message.parts;
  expect([part.mediaState, part.metadata.fileName]).toEqual(["available", "sea.png"]);
  const picture = await get(`/api/blobs/${part.blobId}`);
  expect([picture.status, picture.headers.get("content-type")]).toEqual([200, "image/png"]);
  expect(Buffer.from(await picture.arrayBuffer())).toEqual(PNG);
});

test("a page or a drawing somebody sent is only data; an id is never a path", async () => {
  for (const name of ["page.html", "drawing.svg"]) {
    const page = await get(`/api/blobs/${stored.get(name)}`);
    expect([page.status, page.headers.get("content-type"), page.headers.get("x-content-type-options")], name).toEqual([200, "application/octet-stream", "nosniff"]);
    expect(page.headers.get("content-security-policy")).toStartWith("sandbox");
  }
  const file = path.relative(chat.blobStore.blobsDir, stored.get(stored.get("voice.wav")).storagePath);
  for (const id of ["nothing", file, encodeURIComponent(file), encodeURIComponent(`../blobs/${file}`), "..%2F..%2Fsession.sock"]) {
    const none = await get(`/api/blobs/${id}`);
    expect([none.status, none.headers.get("cache-control")], id).not.toContain("private, max-age=86400");
    expect(none.status, id).toBe(404);
  }
});

test("only the person's own pages get it", async () => {
  const route = `/api/blobs/${stored.get("voice.wav")}`;
  expect((await get(route, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" })).status).toBe(403);
  try {
    caller = { ...person, appId: "com.example.notes", trust: "local", permissions: [] };
    expect((await get(route)).status).toBe(403);
    caller = { ...person, user: "greeter", appId: "os-core", permissions: [] };
    expect((await get(route)).status).toBe(403);
  } finally { caller = person; }
});
