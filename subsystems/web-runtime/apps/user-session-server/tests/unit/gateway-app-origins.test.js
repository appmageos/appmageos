// Per-app origins and app-scoped tokens (app-spec §11.2 security 1/3, audit F1/F2/F8).
// On the old gateway every host was the system origin: an app host served the system page with
// no token, no CSP and no framing rule, and an installed app had no identity of its own. Each case
// below fails there.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { AppRegistry } from "../../src/gateway/AppRegistry.js";
import { AssetServer } from "../../src/gateway/AssetServer.js";
import { CapabilityVerifier } from "../../src/gateway/CapabilityVerifier.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { SessionRouter, forwardHeaders } from "../../src/gateway/SessionRouter.js";
import { OwnFiles } from "../../src/session/OwnFiles.js";
import { OWN_FILES_PATH } from "../../src/shared/own-files.js";
import { sessionAnswering } from "../support/account-files.js";
import { appHostLabel, appOrigin, classifyHost, connectSourcesFor } from "../../src/gateway/AppOrigins.js";
import { authenticateGatewayIdentity, authenticateGatewayRequest } from "../../src/session/main.js";
import { account } from "../account.js";

const me = account();
const NOTES = "org.example.Notes";
const TIMER = "org.example.Timer";
let root;
let verifier;
let sessions;
let gateway;
let runtime;
let proxied;
let peer;
// What the session answers to CreationRpc.openAppRoot (helper C's installedAppRoot): by default the
// plain version folder (a folder install); a test can point an app at a mounted image or turn it off.
const sessionRoots = new Map();
let rootCalls = [];

async function installApp(id, { trust = "local", grants = [], files = {} } = {}) {
  const base = join(root, "data", "appmage", "apps", id);
  const version = join(base, "versions", "1");
  await mkdir(join(version, "src", "client", "components"), { recursive: true });
  await mkdir(join(version, "src", "server"), { recursive: true });
  await writeFile(join(version, "app.json"), JSON.stringify({ id, name: id.split(".").pop(), kind: "app", version: "1.0.0",
    launch: { mode: "component", component: { module: "src/client/components/Root.js", export: "Root" } } }));
  await writeFile(join(version, "src", "client", "components", "Root.js"), "export class Root {}");
  await writeFile(join(version, "src", "server", "secret.js"), "backend only");
  for (const [name, text] of Object.entries(files)) await writeFile(join(version, name), text);
  await writeFile(join(base, "state.json"), JSON.stringify({ id, trust, current: 1, versions: [1], grants }));
  return version;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "appmage-app-origins-"));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "index.html"), "system page");
  await writeFile(join(root, "passwd"), "greeter:x:961:961::/:/usr/bin/nologin\n");
  await mkdir(join(root, "sessions", String(me.uid)), { recursive: true });
  runtime = createServer();
  await new Promise((resolve, reject) => runtime.listen(join(root, "sessions", String(me.uid), "runtime.sock"), resolve).once("error", reject));
  const version = await installApp(NOTES, { grants: ["network:api.example.org", "network"] });
  await symlink("/etc/passwd", join(version, "src", "client", "escape.js"));
  await installApp(TIMER, { trust: "side-loaded" });
  verifier = new CapabilityVerifier(Buffer.alloc(32, 7));
  sessions = new SessionRouter({ socketRoot: join(root, "sessions"), passwdPath: join(root, "passwd"), authenticate: token => verifier.verify(token) });
  sessions.verifier = verifier;
  await sessions.activateCapability({ uid: me.uid, sessionId: "login-1" });
  const ownFiles = sessionAnswering(new OwnFiles({ dataHome: join(root, "data"), uid: me.uid, appMounts: join(root, "run", "appmage", "apps"), mountOwner: me.uid }));
  gateway = new GatewayServer({
    coreAssets: join(root, "assets"),
    registry: new AppRegistry(),
    sessions,
    proxy: async (request, endpoint, identity) => {
      if (new URL(request.url).pathname.startsWith(OWN_FILES_PATH)) return ownFiles(request, endpoint, identity);
      const body = new URL(request.url).pathname === "/rpc" ? await request.clone().json().catch(() => null) : null;
      if (body?.method === "CreationRpc.openAppRoot") {
        rootCalls.push({ appId: body.params.appId, as: identity.appId, trust: identity.trust ?? null });
        const answer = sessionRoots.get(body.params.appId) || { ok: true, root: join(root, "data", "appmage", "apps", body.params.appId, "versions", "1"), version: 1, image: false };
        return Response.json({ v: 1, type: "result", id: body.id, result: answer });
      }
      proxied = { endpoint, appId: identity.appId, trust: identity.trust, headers: Object.fromEntries(forwardHeaders(request, identity)) };
      return Response.json({ ok: true });
    },
    peerUid: async () => peer,
  });
});

afterAll(async () => {
  await new Promise(resolve => runtime.close(resolve));
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => { proxied = null; peer = me.uid; rootCalls = []; });

const systemToken = () => verifier.issue({ uid: me.uid, user: me.username, appId: "user-session-server", sessionId: "login-1", expiresAt: Date.now() + 60_000 });
const hostOf = id => `${appHostLabel(id)}.app.localhost:7070`;
const originOf = id => appOrigin(id, 7070);
const call = (url, init = {}) => gateway.fetch(new Request(url, init));
const rpc = (url, headers = {}) => call(url, { method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ v: 1, type: "request", id: 1, method: "WallpaperRpc.getWallpapers", params: {} }) });

async function appToken(appId) {
  const res = await call("http://localhost:7070/api/session/app-token", {
    method: "POST", headers: { authorization: `Bearer ${systemToken()}`, origin: "http://localhost:7070", "content-type": "application/json" },
    body: JSON.stringify({ appId }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

describe("app origins", () => {
  test("every app gets one host label, and only the gateway's port is an app host", () => {
    expect(appHostLabel(NOTES)).toMatch(/^[a-z2-7]{26}$/);
    expect(appHostLabel(NOTES)).toBe(appHostLabel(NOTES.toLowerCase()));
    expect(appHostLabel(NOTES)).not.toBe(appHostLabel(TIMER));
    expect(classifyHost(new Request(`http://${hostOf(NOTES)}/`), 7070)).toMatchObject({ kind: "app", origin: originOf(NOTES) });
    expect(classifyHost(new Request(`http://${appHostLabel(NOTES)}.app.localhost:9999/`), 7070).kind).toBe("invalid");
    expect(classifyHost(new Request("http://experience.localhost:7070/"), 7070).kind).toBe("experience");
    expect(classifyHost(new Request("http://localhost:7070/"), 7070).kind).toBe("system");
  });

  test("the desktop mints an app token; nobody else does", async () => {
    const minted = await appToken(NOTES);
    expect(minted).toMatchObject({ appId: NOTES, trust: "local", origin: originOf(NOTES), url: `${originOf(NOTES)}/` });
    expect(verifier.verify(minted.token)).toMatchObject({ aud: "app", appId: NOTES, trust: "local", sessionId: "login-1" });

    const noToken = await call("http://localhost:7070/api/session/app-token", { method: "POST", body: JSON.stringify({ appId: NOTES }) });
    expect(noToken.status).toBe(401);
    const asApp = await call("http://localhost:7070/api/session/app-token", { method: "POST", headers: { authorization: `Bearer ${minted.token}` }, body: JSON.stringify({ appId: TIMER }) });
    expect(asApp.status).toBe(401);
    for (const appId of ["org.appmage.Files", "org.example.Missing"]) {
      const res = await call("http://localhost:7070/api/session/app-token", { method: "POST", headers: { authorization: `Bearer ${systemToken()}` }, body: JSON.stringify({ appId }) });
      expect([403, 404]).toContain(res.status);
    }
  });

  test("an app host serves nothing without its own app cookie", async () => {
    for (const path of ["/", "/src/client/components/Root.js"]) {
      expect((await call(`http://${hostOf(NOTES)}${path}`)).status).toBe(401);
    }
    expect((await rpc(`http://${hostOf(NOTES)}/rpc`)).status).toBe(401);
    // A system token, as a bearer or as the system cookie, is not an app session.
    expect((await rpc(`http://${hostOf(NOTES)}/rpc`, { authorization: `Bearer ${systemToken()}` })).status).toBe(401);
    expect((await rpc(`http://${hostOf(NOTES)}/rpc`, { cookie: `appmage_session=${systemToken()}` })).status).toBe(401);
    expect(proxied).toBeNull();
  });

  test("an app's token is refused on another app's host and on the system origin", async () => {
    const notes = await appToken(NOTES);
    expect((await rpc(`http://${hostOf(TIMER)}/rpc`, { cookie: `appmage_app=${notes.token}`, origin: originOf(TIMER) })).status).toBe(401);
    expect((await rpc("http://localhost:7070/rpc", { authorization: `Bearer ${notes.token}` })).status).toBe(401);
    expect((await rpc("http://localhost:7070/rpc", { cookie: `appmage_session=${notes.token}` })).status).toBe(401);
    expect(proxied).toBeNull();
  });

  test("RPC from an app host carries the app's id and trust, and needs its exact Origin", async () => {
    const timer = await appToken(TIMER);
    const notes = await appToken(NOTES);
    // Same site, other app's page: refused before the token is even read.
    expect((await rpc(`http://${hostOf(TIMER)}/rpc`, { cookie: `appmage_app=${timer.token}`, origin: originOf(NOTES) })).status).toBe(403);
    // A cookie tossed in by another app on the same site does not change who is calling.
    const res = await rpc(`http://${hostOf(TIMER)}/rpc`, { cookie: `appmage_app=${notes.token}; appmage_app=${timer.token}`, origin: originOf(TIMER), "x-appmage-trust": "store" });
    expect(res.status).toBe(200);
    expect(proxied).toMatchObject({ appId: TIMER, trust: "side-loaded" });
    expect(proxied.headers["x-appmage-trust"]).toBe("side-loaded");
    expect(proxied.headers["x-appmage-app-id"]).toBe(TIMER);
    expect(proxied.headers.cookie).toBeUndefined();
  });

  test("app pages get a strict CSP from the app's network grant and may not be framed", async () => {
    const notes = await appToken(NOTES);
    const res = await call(`http://${hostOf(NOTES)}/`, { headers: { cookie: `appmage_app=${notes.token}` } });
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(`connect-src 'self' ws://${hostOf(NOTES)} https://api.example.org wss://api.example.org`);
    expect(csp).not.toMatch(/unsafe-eval|\*/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.text()).toContain('src="/__appmage/boot.js"');
    expect(connectSourcesFor(["network", "camera", "network:*.evil"])).toEqual([]);
  });

  test("an app host serves only the package's client files, never the system's or its backend", async () => {
    const notes = await appToken(NOTES);
    const get = path => call(`http://${hostOf(NOTES)}${path}`, { headers: { cookie: `appmage_app=${notes.token}` } });
    expect((await get("/src/client/components/Root.js")).status).toBe(200);
    for (const path of ["/src/server/secret.js", "/app.json", "/src/client/escape.js", "/api/files/stream?path=/etc/passwd", "/desktop", "/core/ApplicationClient.js", "/experience-project/x.js"]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(proxied).toBeNull();
  });

  test("an app renews its own HttpOnly cookie; the token never reaches its script", async () => {
    const notes = await appToken(NOTES);
    const res = await call(`http://${hostOf(NOTES)}/api/session/refresh`, { method: "POST", headers: { cookie: `appmage_app=${notes.token}`, origin: originOf(NOTES) } });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^appmage_app=[^;]+; Path=\/; Max-Age=900; HttpOnly; SameSite=Strict$/);
    expect(JSON.stringify(await res.json())).not.toContain(notes.token.split(".")[0]);
    // The system refresh route never renews an app token as a system session.
    expect((await call("http://localhost:7070/api/session/refresh", { method: "POST", headers: { authorization: `Bearer ${notes.token}` } })).status).toBe(401);
  });

  test("an uninstalled app's token stops working", async () => {
    const id = "org.example.Gone";
    await installApp(id);
    const gone = await appToken(id);
    await rm(join(root, "data", "appmage", "apps", id), { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 2_100));
    expect((await call(`http://${hostOf(id)}/`, { headers: { cookie: `appmage_app=${gone.token}` } })).status).toBe(403);
  });
});

describe("app tokens always carry an installed app's trust (helper A's gate invariant)", () => {
  // Signed with the real key, so only the claims decide.
  const forge = claims => {
    const payload = Buffer.from(JSON.stringify({ uid: String(me.uid), user: me.username, userId: String(me.uid), sessionId: "login-1", exp: Date.now() + 60_000, ...claims })).toString("base64url");
    return `${payload}.${createHmac("sha256", Buffer.alloc(32, 7)).update(payload).digest("base64url")}`;
  };

  test("an app token cannot be minted without an external trust", async () => {
    const base = { uid: me.uid, appId: NOTES, sessionId: "login-1", expiresAt: Date.now() + 60_000, aud: "app" };
    expect(() => verifier.issue(base)).toThrow();
    expect(() => verifier.issue({ ...base, trust: "system" })).toThrow();
    expect(() => verifier.issue({ ...base, trust: "root" })).toThrow();
    const minted = await appToken(NOTES);
    expect(["local", "store", "side-loaded"]).toContain(verifier.verify(minted.token).trust);
  });

  test("an app host refuses a token with no trust, with trust system, or with no app audience", async () => {
    for (const claims of [{ appId: NOTES, aud: "app" }, { appId: NOTES, aud: "app", trust: "system" }, { appId: NOTES, trust: "local" }, { appId: NOTES }]) {
      const token = forge(claims);
      expect((await rpc(`http://${hostOf(NOTES)}/rpc`, { cookie: `appmage_app=${token}`, origin: originOf(NOTES) })).status).toBe(401);
      expect((await call(`http://${hostOf(NOTES)}/`, { headers: { cookie: `appmage_app=${token}` } })).status).toBe(401);
    }
    expect(proxied).toBeNull();
    // The well-formed token passes, and the trust forwarded is always an external one.
    expect((await rpc(`http://${hostOf(NOTES)}/rpc`, { cookie: `appmage_app=${forge({ appId: NOTES, aud: "app", trust: "store" })}`, origin: originOf(NOTES) })).status).toBe(200);
    expect(proxied.trust).toBe("local");
  });

  test("a token claiming system trust is refused on the system origin too", async () => {
    expect((await rpc("http://localhost:7070/rpc", { authorization: `Bearer ${forge({ appId: NOTES, aud: "app", trust: "system" })}` })).status).toBe(401);
  });
});

describe("the Experience origin", () => {
  test("is read-only and has no RPC or system routes", async () => {
    expect((await rpc("http://experience.localhost:7070/rpc", { cookie: `appmage_session=${systemToken()}` })).status).toBe(403);
    expect((await call("http://experience.localhost:7070/desktop")).status).toBe(404);
    expect((await call("http://experience.localhost:7070/api/files/stream?path=/etc/passwd", { headers: { authorization: `Bearer ${systemToken()}` } })).status).toBe(404);
    expect(proxied).toBeNull();
  });

  test("an Experience reaches no other server, and what its runtime needs stays allowed", async () => {
    for (const path of ["/experience-host/experience-runtime.html", "/experience-host/missing.js", "/experience-asset-cache/abc", "/experience-project/default/x.js"]) {
      const policy = (await call(`http://experience.localhost:7070${path}`)).headers.get("content-security-policy") || "";
      const rules = Object.fromEntries(policy.split(";").map((part) => part.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
      expect(rules["default-src"]).toEqual(["'none'"]);
      const own = new Set(["'self'", "'none'", "'unsafe-inline'", "'unsafe-eval'", "data:", "blob:"]);
      expect(Object.values(rules).flat().filter((source) => !own.has(source))).toEqual([]);
      for (const source of ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:"]) expect(rules["script-src"]).toContain(source);
      for (const kind of ["connect-src", "img-src", "media-src"]) expect(rules[kind]).toEqual(["'self'", "data:", "blob:"]);
      expect(rules["worker-src"]).toContain("blob:");
      expect(rules["form-action"]).toEqual(["'none'"]);
    }
  });

  test("the runtime page is on the Experience origin and nowhere else", async () => {
    const installed = gateway.experienceHostAssets;
    await mkdir(join(root, "experience-host"), { recursive: true });
    await writeFile(join(root, "experience-host", "experience-runtime.html"), "runtime");
    gateway.experienceHostAssets = new AssetServer({ root: join(root, "experience-host") });
    try {
      const path = "/experience-host/experience-runtime.html?project=x";
      expect((await call(`http://experience.localhost:7070${path}`)).status).toBe(200);
      expect((await call(`http://localhost:7070${path}`, { headers: { cookie: `appmage_session=${systemToken()}` } })).status).toBe(404);
    } finally {
      gateway.experienceHostAssets = installed;
    }
  });

  test("gives the person's projects only to the Experience page itself", async () => {
    const url = "http://experience.localhost:7070/experience-project/default/x.js";
    expect((await call(url)).status).toBe(403);
    expect((await call(url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call(url, { headers: { referer: "https://evil.example/" } })).status).toBe(403);
    // From the page itself the request reaches the per-uid project root (absent here: 404).
    expect((await call(url, { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(404);
  });
});

describe("session identity", () => {
  test("an installed app's identity carries its trust and no wildcard permissions", () => {
    const headers = new Headers({ "x-appmage-uid": String(process.getuid()), "x-appmage-app-id": NOTES, "x-appmage-trust": "store" });
    expect(authenticateGatewayRequest(new Request("http://session/rpc", { headers }))).toMatchObject({ appId: NOTES, trust: "store", permissions: [] });
    expect(authenticateGatewayIdentity({ uid: process.getuid(), appId: NOTES, trust: "local" })).toMatchObject({ trust: "local", permissions: [] });
    expect(authenticateGatewayIdentity({ uid: process.getuid(), appId: "user-session-server" }).permissions).toEqual(["*"]);
    expect(() => authenticateGatewayIdentity({ uid: process.getuid(), appId: NOTES, trust: "system" })).toThrow();
  });
});

// Helper E's blocker (2026-12-06): a package install keeps its source inside image.erofs;
// versions/<n>/ holds only app.json, package.json and the image. The old gateway served
// versions/<n>/ itself, so every window file was a 404 and installed app windows were blank.
describe("installed app files come from the session's mounted app root", () => {
  const WATER = "org.example.Water";
  let mount;

  beforeAll(async () => {
    const base = join(root, "data", "appmage", "apps", WATER);
    await mkdir(join(base, "versions", "1"), { recursive: true });
    await writeFile(join(base, "versions", "1", "app.json"), JSON.stringify({ id: WATER, name: "Water", kind: "app", version: "1.0.0",
      launch: { mode: "component", component: { module: "src/client/components/WaterTrackerApp.js", export: "WaterTrackerApp" } } }));
    await writeFile(join(base, "versions", "1", "image.erofs"), "image bytes");
    await writeFile(join(base, "state.json"), JSON.stringify({ id: WATER, trust: "local", current: 1, versions: [1], grants: [] }));
    mount = join(root, "run", "appmage", "apps", String(me.uid), `${WATER}@1`);
    await mkdir(join(mount, "src", "client", "components"), { recursive: true });
    await writeFile(join(mount, "src", "client", "components", "WaterTrackerApp.js"), "export class WaterTrackerApp {} // v1");
    await writeFile(join(mount, "src", "client", "index.html"), "<!doctype html><title>Water</title>");
    sessionRoots.set(WATER, { ok: true, root: mount, version: 1, image: true });
  });

  test("window files are served from the mounted image, asked for as the system and cached", async () => {
    const water = await appToken(WATER);
    const get = path => call(`http://${hostOf(WATER)}${path}`, { headers: { cookie: `appmage_app=${water.token}` } });
    const module = await get("/src/client/components/WaterTrackerApp.js");
    expect(module.status).toBe(200);
    expect(await module.text()).toContain("// v1");
    expect((await get("/")).status).toBe(200);
    expect(rootCalls).toEqual([{ appId: WATER, as: "user-session-server", trust: null }]);
    expect(proxied).toBeNull();
  });

  test("an update or rollback (a new current version) is served from the new root at once", async () => {
    const water = await appToken(WATER);
    const get = path => call(`http://${hostOf(WATER)}${path}`, { headers: { cookie: `appmage_app=${water.token}` } });
    await get("/src/client/components/WaterTrackerApp.js");
    const base = join(root, "data", "appmage", "apps", WATER);
    await mkdir(join(base, "versions", "2"), { recursive: true });
    await writeFile(join(base, "versions", "2", "app.json"), JSON.stringify({ id: WATER, name: "Water", kind: "app", version: "2.0.0",
      launch: { mode: "component", component: { module: "src/client/components/WaterTrackerApp.js", export: "WaterTrackerApp" } } }));
    await writeFile(join(base, "state.json"), JSON.stringify({ id: WATER, trust: "local", current: 2, previous: 1, versions: [1, 2], grants: [] }));
    const mount2 = join(root, "run", "appmage", "apps", String(me.uid), `${WATER}@2`);
    await mkdir(join(mount2, "src", "client", "components"), { recursive: true });
    await writeFile(join(mount2, "src", "client", "components", "WaterTrackerApp.js"), "export class WaterTrackerApp {} // v2");
    sessionRoots.set(WATER, { ok: true, root: mount2, version: 2, image: true });
    gateway.installedApps.cache.clear();
    expect(await (await get("/src/client/components/WaterTrackerApp.js")).text()).toContain("// v2");
    expect(rootCalls.length).toBeGreaterThanOrEqual(1);
  });

  test("the session names a version, never a place: a folder it names is not served", async () => {
    const water = await appToken(WATER);
    const elsewhere = join(root, "elsewhere");
    await mkdir(join(elsewhere, "src", "client"), { recursive: true });
    await writeFile(join(elsewhere, "src", "client", "x.js"), "not the app");
    for (const answer of [{ ok: true, root: elsewhere, version: 1, image: false }, { ok: true, root: elsewhere, version: "../../elsewhere", image: true }]) {
      sessionRoots.set(WATER, answer);
      gateway.appRoots.clear();
      const res = await call(`http://${hostOf(WATER)}/src/client/x.js`, { headers: { cookie: `appmage_app=${water.token}` } });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });

  test("a folder install's files are opened as the account's own, never through a link", async () => {
    const FOLDER = "local.me.Folder";
    await installApp(FOLDER, { files: { "src/client/ok.js": "mine" } });
    const base = join(root, "data", "appmage", "apps", FOLDER, "versions", "1", "src", "client");
    await writeFile(join(root, "outside.js"), "not served");
    await symlink(join(root, "outside.js"), join(base, "out.js"));
    execFileSync("mkfifo", [join(base, "pipe.js")]);
    gateway.installedApps.cache.clear();
    const app = await appToken(FOLDER);
    const get = (name) => call(`http://${hostOf(FOLDER)}/src/client/${name}`, { headers: { cookie: `appmage_app=${app.token}` } });
    expect(await (await get("ok.js")).text()).toBe("mine");
    expect((await get("out.js")).status).toBe(404);
    expect((await get("pipe.js")).status).toBe(404);
  });

  test("an app that is turned off gets no files", async () => {
    const water = await appToken(WATER);
    sessionRoots.set(WATER, { ok: false, code: "APP_DISABLED", error: "Water is turned off" });
    gateway.appRoots.clear();
    const res = await call(`http://${hostOf(WATER)}/src/client/components/WaterTrackerApp.js`, { headers: { cookie: `appmage_app=${water.token}` } });
    expect(res.status).toBe(403);
  });
});
