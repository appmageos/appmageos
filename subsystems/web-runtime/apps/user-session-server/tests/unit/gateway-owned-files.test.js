import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AssetServer, NO_STORE } from "../../src/gateway/AssetServer.js";
import { localAccountFiles } from "../support/account-files.js";
import { AccountFiles } from "../../src/gateway/AccountFiles.js";
import { forwardHeaders } from "../../src/gateway/SessionRouter.js";
import { OwnFiles } from "../../src/session/OwnFiles.js";
import { InstalledApps } from "../../src/gateway/AppOrigins.js";
import { openOwnedFile, readOwnedText } from "../../src/gateway/OwnedFiles.js";

// Review 2026-12-16: the gateway runs as root and serves files from each account's data home (in
// the person's home since 0.3). A link the account plants there must never make root read
// another file, a FIFO must never block it, and only the account's own regular files are served.

const me = process.getuid();
let root;
afterEach(async () => root && rm(root, { recursive: true, force: true }));

async function tree() {
  root = await mkdtemp(join(tmpdir(), "appmage-owned-"));
  await mkdir(join(root, "inside"), { recursive: true });
  await writeFile(join(root, "inside", "ok.txt"), "mine");
  await writeFile(join(root, "outside.txt"), "not served");
  await symlink(join(root, "outside.txt"), join(root, "inside", "escape.txt"));
  await symlink("/etc/passwd", join(root, "inside", "passwd"));
  execFileSync("mkfifo", [join(root, "inside", "pipe")]);
  return join(root, "inside");
}

describe("files read by the root gateway from an account's tree", () => {
  test("serves the account's own regular file", async () => {
    const base = await tree();
    expect(await readOwnedText(base, "ok.txt", me)).toBe("mine");
  });

  test("never follows a link out of the tree, never opens a FIFO, never another owner's file", async () => {
    const base = await tree();
    expect(await openOwnedFile(base, "escape.txt", me)).toBeNull();
    expect(await openOwnedFile(base, "passwd", me)).toBeNull();
    expect(await openOwnedFile(base, "pipe", me)).toBeNull();
    expect(await openOwnedFile(base, "ok.txt", me + 1)).toBeNull();
    expect(await openOwnedFile("/etc", "passwd", me)).toBeNull(); // root-owned, not the account's
  });

  test("Experience projects of an account are served only from its own files", async () => {
    const base = await tree();
    const assets = new AssetServer({ root: base, cacheControl: NO_STORE, ownerUid: me });
    const ok = await assets.serve("/ok.txt", new Request("http://local/"));
    expect(await ok.text()).toBe("mine");
    expect(await assets.serve("/pipe", new Request("http://local/"))).toBeNull();
    const other = new AssetServer({ root: base, cacheControl: NO_STORE, ownerUid: me + 1 });
    expect(await other.serve("/ok.txt", new Request("http://local/"))).toBeNull();
  });

  test("chat media come from the caller's data home and never through a link or a FIFO", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-owned-"));
    const media = join(root, "appmage", "chat", "media");
    await mkdir(media, { recursive: true });
    await writeFile(join(media, "a.jpg"), "picture");
    await symlink("/etc/passwd", join(media, "b.jpg"));
    execFileSync("mkfifo", [join(media, "c.jpg")]);
    const files = localAccountFiles({ dataHome: root, uid: me });
    const get = (name) => files.serve(me, "chat-media", name, new Request("http://local/"));
    expect(await (await get("/a.jpg")).text()).toBe("picture");
    for (const name of ["/b.jpg", "/c.jpg", "/../media/a.jpg", "/%2e%2e%2fmedia%2fa.jpg", "/"]) expect(await get(name)).toBeNull();
  });

  test("the session answers for its own files only to the gateway, and the gateway only for a real account", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-owned-"));
    await mkdir(join(root, "appmage", "chat", "media"), { recursive: true });
    await writeFile(join(root, "appmage", "chat", "media", "a.jpg"), "picture");
    const session = new OwnFiles({ dataHome: root, uid: me });
    const asked = (headers) => session.handle(new Request("http://appmage.local/internal/own-files/chat-media/a.jpg", { headers }));
    expect((await asked({})).status).toBe(403);
    // What a page sends never arrives there: the gateway takes the header off everything it passes on.
    const fromPage = forwardHeaders(new Request("http://localhost/", { headers: { "x-appmage-own-files": "1" } }), { uid: String(me), appId: "user-session-server", ownFiles: true });
    expect((await asked(fromPage)).status).toBe(403);
    const files = localAccountFiles({ dataHome: root, uid: me });
    for (const uid of [0, -1, "1e9x", null, "../1000"]) expect(await files.serve(uid, "chat-media", "/a.jpg", new Request("http://local/"))).toBeNull();
    const gone = new AccountFiles({ proxy: async () => { throw new Error("no session"); } });
    await expect(gone.serve(me, "chat-media", "/a.jpg", new Request("http://local/"))).rejects.toThrow();
    expect(await gone.apps(me)).toEqual([]);
  });

  test("the gateway checks again what decides an app's rights", async () => {
    const files = new AccountFiles({ proxy: async () => Response.json({ apps: [{ id: "org.example.A", trust: "local", version: 2, grants: ["files"] }, { id: "org.appmage.Settings", trust: "local", version: 1 }, { id: "org.example.B", trust: "system", version: 1 }, null] }) });
    expect((await files.apps(me)).map((app) => [app.id, app.version, app.grants])).toEqual([["org.example.A", 2, ["files"]]]);
  });

  test("an installed app's state file planted as a FIFO does not block the listing", async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-owned-"));
    await mkdir(join(root, "appmage", "apps", "local.me.Pipe"), { recursive: true });
    execFileSync("mkfifo", [join(root, "appmage", "apps", "local.me.Pipe", "state.json")]);
    const apps = new InstalledApps({ dataHomeFor: async () => root });
    expect(await apps.list(String(me || 1000))).toEqual([]);
  });
});
