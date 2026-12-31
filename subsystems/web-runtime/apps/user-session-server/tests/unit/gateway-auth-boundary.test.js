// Audit U1/U2: no tokenless RPC, no unauthenticated token minting.
// Each case here passed on the old gateway (originPath/Referer "/desktop" gave
// the first logged-in user's identity; minting with no secret configured
// issued a token to any caller) and must be refused now.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { AppRegistry } from "../../src/gateway/AppRegistry.js";
import { CapabilityVerifier } from "../../src/gateway/CapabilityVerifier.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { SessionRouter } from "../../src/gateway/SessionRouter.js";
import { ensureSecret } from "../support/session-secret.js";
import { GreeterSecret, SessionSecrets, loopbackPeerUid, originAllowed } from "../../src/gateway/CallerIdentity.js";
import { account } from "../account.js";

const me = account();
const GREETER_UID = 961;
const SECRET = "a".repeat(64);
let root;
let verifier;
let sessions;
let gateway;
let runtime;
let callerUid;
let proxied;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "appmage-auth-boundary-"));
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "index.html"), "page");
  await writeFile(join(root, "passwd"), `greeter:x:${GREETER_UID}:${GREETER_UID}::/:/usr/bin/nologin\n`);
  await writeFile(join(root, "greeter-secret"), `${SECRET}\n`);
  // A live runtime socket for the logged-in person, as on a real desktop.
  await mkdir(join(root, "sessions", String(me.uid)), { recursive: true });
  runtime = createServer();
  await new Promise((resolve, reject) => runtime.listen(join(root, "sessions", String(me.uid), "runtime.sock"), resolve).once("error", reject));
  verifier = new CapabilityVerifier(Buffer.alloc(32, 9));
  sessions = new SessionRouter({
    socketRoot: join(root, "sessions"),
    passwdPath: join(root, "passwd"),
    authenticate: token => verifier.verify(token),
  });
  sessions.verifier = verifier;
  gateway = new GatewayServer({
    coreAssets: join(root, "assets"),
    registry: new AppRegistry(),
    sessions,
    proxy: async (_request, endpoint, identity) => {
      proxied = { endpoint, uid: identity.uid, user: identity.user };
      return Response.json(proxied);
    },
    peerUid: async () => callerUid,
    greeterSecret: new GreeterSecret({ path: join(root, "greeter-secret") }),
  });
});

afterAll(async () => {
  await new Promise(resolve => runtime.close(resolve));
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  proxied = null;
  callerUid = null;
});

const rpcBody = JSON.stringify({ v: 1, type: "request", id: 1, method: "WallpaperRpc.getWallpapers", params: {} });
const post = (url, headers = {}) => gateway.fetch(new Request(url, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: rpcBody,
}));
const mint = (params, headers = {}) => gateway.fetch(new Request("http://localhost:7070/rpc", {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ v: 1, id: 7, method: "AuthRpc.issueGreetdSessionToken", params }),
}));
const liveToken = async () => {
  const sessionId = "desktop-login";
  await sessions.activateCapability({ uid: me.uid, sessionId });
  return verifier.issue({ uid: me.uid, user: me.username, userId: `unix:${me.uid}`, appId: "user-session-server", sessionId, expiresAt: Date.now() + 60_000 });
};

describe("U1: no request reaches a person's runtime without a valid token", () => {
  test("originPath=/desktop without a token is refused", async () => {
    const response = await post("http://localhost:7070/rpc?originPath=/desktop");
    expect(response.status).toBe(401);
    expect(proxied).toBeNull();
  });

  test("a Referer under /desktop without a token is refused", async () => {
    const response = await post("http://localhost:7070/rpc", { referer: "http://localhost:7070/desktop/panel" });
    expect(response.status).toBe(401);
    expect(proxied).toBeNull();
  });

  test("a junk token plus originPath=/desktop is refused", async () => {
    const response = await post("http://localhost:7070/rpc?originPath=/desktop", { authorization: "Bearer junk" });
    expect(response.status).toBe(401);
    expect(proxied).toBeNull();
  });

  test("a token from a replaced login is refused, even from /desktop", async () => {
    const token = await liveToken();
    await sessions.activateCapability({ uid: me.uid, sessionId: "a-newer-login" });
    const response = await post("http://localhost:7070/rpc?originPath=/desktop", { authorization: `Bearer ${token}` });
    expect(response.status).toBe(401);
  });

  test("the /desktop page path itself grants nothing to /runtime", async () => {
    const response = await gateway.handle(new Request("http://localhost:7070/runtime?originPath=/desktop", {
      headers: { upgrade: "websocket" },
    }), { upgrade: () => true });
    expect(response.status).toBe(401);
  });

  test("a valid token from our own origin is routed to that person's runtime", async () => {
    const token = await liveToken();
    const response = await post("http://localhost:7070/rpc", { authorization: `Bearer ${token}`, origin: "http://localhost:7070" });
    expect(response.status).toBe(200);
    expect(proxied.uid).toBe(String(me.uid));
  });

  test("an expired token is accepted only while its login is the active one", async () => {
    const sessionId = "long-running-login";
    await sessions.activateCapability({ uid: me.uid, sessionId });
    const expired = verifier.issue({ uid: me.uid, user: me.username, appId: "user-session-server", sessionId, expiresAt: Date.now() - 1000 });
    expect((await post("http://localhost:7070/rpc", { cookie: `appmage_session=${expired}` })).status).toBe(200);
    await sessions.activateCapability({ uid: me.uid, sessionId: "after-relogin" });
    expect((await post("http://localhost:7070/rpc", { cookie: `appmage_session=${expired}` })).status).toBe(401);
    const noGeneration = verifier.issue({ uid: me.uid, user: me.username, appId: "user-session-server", expiresAt: Date.now() - 1000 });
    expect((await post("http://localhost:7070/rpc", { authorization: `Bearer ${noGeneration}` })).status).toBe(401);
  });

  test("an address or Referer under /login is nobody's identity", async () => {
    for (const uid of [null, 65534, me.uid]) {
      callerUid = uid;
      expect((await post("http://localhost:7070/rpc?originPath=/login")).status).toBe(401);
      expect((await post("http://localhost:7070/rpc", { referer: "http://localhost:7070/login" })).status).toBe(401);
      expect((await gateway.handle(new Request("http://localhost:7070/runtime?originPath=/login", { headers: { upgrade: "websocket" } }), { upgrade: () => true })).status).toBe(401);
    }
    expect(proxied).toBeNull();
  });

  test("the greeter account's own connection reaches only the greeter's runtime", async () => {
    callerUid = GREETER_UID;
    const response = await post("http://localhost:7070/rpc?originPath=/login");
    expect(response.status).toBe(200);
    expect(proxied.uid).toBe(String(GREETER_UID));
    expect(proxied.user).toBe("greeter");
  });

  test("a website's simple POST is refused even with a valid cookie", async () => {
    const token = await liveToken();
    const response = await gateway.fetch(new Request("http://localhost:7070/rpc", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example", cookie: `appmage_session=${token}` },
      body: rpcBody,
    }));
    expect(response.status).toBe(403);
    expect(proxied).toBeNull();
  });

  test("a sandboxed frame (Origin null) is refused", async () => {
    const token = await liveToken();
    const response = await post("http://localhost:7070/rpc", { origin: "null", authorization: `Bearer ${token}` });
    expect(response.status).toBe(403);
  });

  test("a cross-origin WebSocket upgrade is refused", async () => {
    const token = await liveToken();
    const response = await gateway.handle(new Request("http://localhost:7070/runtime", {
      headers: { upgrade: "websocket", origin: "https://evil.example", cookie: `appmage_session=${token}` },
    }), { upgrade: () => true });
    expect(response.status).toBe(403);
  });
});

describe("U2: session tokens are minted only for a caller the kernel vouches for", () => {
  test("an unknown local caller cannot mint, even with no secret configured", async () => {
    callerUid = 65534;
    const response = await mint({ username: me.username });
    expect(response.status).toBe(401);
    expect((await response.json()).result).toBeUndefined();
  });

  test("an unidentifiable caller cannot mint", async () => {
    callerUid = null;
    const response = await mint({ username: me.username });
    expect(response.status).toBe(403);
  });

  test("a web page cannot mint", async () => {
    callerUid = 0;
    const response = await mint({ username: me.username }, { origin: "http://localhost:7070" });
    expect(response.status).toBe(403);
  });

  test("the greeter needs the per-boot secret", async () => {
    callerUid = GREETER_UID;
    expect((await mint({ username: me.username })).status).toBe(401);
    expect((await mint({ username: me.username, greeterSecret: "wrong" })).status).toBe(401);
  });

  test("the greeter with the secret starts a new login session", async () => {
    callerUid = GREETER_UID;
    await sessions.activateCapability({ uid: me.uid, sessionId: "older-login" });
    const response = await mint({ username: me.username, greeterSecret: SECRET });
    expect(response.status).toBe(200);
    const { result } = await response.json();
    const identity = verifier.verify(result.sessionToken);
    expect(String(identity.uid)).toBe(String(me.uid));
    expect(identity.sessionId).not.toBe("older-login");
    expect(await sessions.activeSessionId(me.uid)).toBe(identity.sessionId);
  });

  test("greeter minting fails closed when the secret file is missing", async () => {
    const closed = new GatewayServer({
      coreAssets: join(root, "assets"), registry: new AppRegistry(), sessions,
      peerUid: async () => GREETER_UID,
      greeterSecret: new GreeterSecret({ path: join(root, "no-such-secret") }),
    });
    const response = await closed.fetch(new Request("http://localhost:7070/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 1, id: 1, method: "AuthRpc.issueGreetdSessionToken", params: { username: me.username, greeterSecret: "" } }),
    }));
    expect(response.status).toBe(401);
  });

  const ownSecret = async () => { await ensureSecret(join(root, "session-secrets")); return (await readFile(join(root, "session-secrets", String(me.uid)), "utf8")).trim(); };

  test("the same account alone is not enough: without the session's secret there is no token", async () => {
    callerUid = me.uid;
    for (const sessionSecret of [undefined, "", "wrong", "0".repeat(64)]) {
      const response = await mint({ username: me.username, sessionSecret });
      expect(response.status).toBe(403);
      const answer = await response.json();
      expect(answer.error.code).toBe("SESSION_SECRET_REQUIRED");
      expect(answer.result).toBeUndefined();
      expect(JSON.stringify(answer)).not.toContain(await ownSecret());
    }
    // Only the account and the gateway can read it, and making it again does not change it.
    const file = await stat(join(root, "session-secrets", String(me.uid)));
    expect(file.mode & 0o777).toBe(0o640);
    expect(file.uid).toBe(me.uid);
    expect((await stat(join(root, "session-secrets"))).mode & 0o777).toBe(0o711);
    const before = await ownSecret();
    await Promise.all([mint({ username: me.username }), mint({ username: me.username })]);
    expect(await ownSecret()).toBe(before);
  });

  test("a secret is one account's: another account's is refused", async () => {
    const secrets = new SessionSecrets({ root: join(root, "other-secrets") });
    await ensureSecret(secrets.root);
    const mine = (await readFile(secrets.file(me.uid), "utf8")).trim();
    expect(await secrets.matches(me.uid, mine)).toBe(true);
    expect(await secrets.matches(me.uid + 1, mine)).toBe(false);
  });

  test("a cut-off or empty secret is replaced; a good one is kept", async () => {
    const secrets = new SessionSecrets({ root: join(root, "repaired-secrets") });
    await mkdir(join(root, "repaired-secrets"));
    const read = async () => (await readFile(secrets.file(me.uid), "utf8")).trim();
    for (const broken of ["", "abc"]) {
      await writeFile(secrets.file(me.uid), broken);
      await ensureSecret(secrets.root);
      const made = await read();
      expect(made).toMatch(/^[0-9a-f]{64}$/u);
      expect(await secrets.matches(me.uid, made)).toBe(true);
      expect((await stat(secrets.file(me.uid))).mode & 0o777).toBe(0o640);
      await ensureSecret(secrets.root);
      expect(await read()).toBe(made);
    }
  });

  test("the gateway's unit may write one folder in /run, and does not own /run/appmage", async () => {
    const unit = await readFile(join(import.meta.dir, "../../systemd/user-session-gateway.service"), "utf8");
    expect(unit).toMatch(/^ProtectSystem=strict$/mu);
    expect(unit).toMatch(/^ReadWritePaths=\/run\/appmage\/session-capabilities$/mu);
    expect(unit).not.toMatch(/^RuntimeDirectory=/mu);
  });

  test("root, and the person's session with its secret, mint without ending the running desktop's session", async () => {
    const desktopToken = await liveToken();
    callerUid = me.uid;
    await mint({ username: me.username });
    for (const [uid, params] of [[0, {}], [me.uid, { sessionSecret: await ownSecret() }]]) {
      callerUid = uid;
      const response = await mint({ username: me.username, ...params });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(verifier.verify(result.sessionToken).sessionId).toBe("desktop-login");
    }
    const still = await post("http://localhost:7070/rpc", { authorization: `Bearer ${desktopToken}` });
    expect(still.status).toBe(200);
  });

  test("tokens are never minted for system accounts", async () => {
    callerUid = 0;
    expect((await mint({ username: "root" })).status).toBe(403);
  });
});

describe("caller identity primitives", () => {
  test("loopbackPeerUid reads the caller's socket owner from /proc/net/tcp", async () => {
    const proc = join(root, "proc");
    await mkdir(join(proc, "net"), { recursive: true });
    const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    await writeFile(join(proc, "net", "tcp"), header +
      // gateway side of the same connection (owned by root): must not match
      "   0: 0100007F:1B9E 0100007F:D431 01 00000000:00000000 00:00000000 00000000     0        0 1 1\n" +
      // caller side: local port 0xD431 = 54321, remote 0x1B9E = 7070
      "   1: 0100007F:D431 0100007F:1B9E 01 00000000:00000000 00:00000000 00000000  1000        0 2 1\n");
    await writeFile(join(proc, "net", "tcp6"), header);
    expect(await loopbackPeerUid({ address: "127.0.0.1", port: 54321 }, 7070, { procRoot: proc })).toBe(1000);
    expect(await loopbackPeerUid({ address: "127.0.0.1", port: 50000 }, 7070, { procRoot: proc })).toBeNull();
    expect(await loopbackPeerUid({ address: "10.0.0.5", port: 54321 }, 7070, { procRoot: proc })).toBeNull();
    expect(await loopbackPeerUid(undefined, 7070, { procRoot: proc })).toBeNull();
  });

  test("originAllowed admits only the gateway's own loopback origins and native clients", () => {
    const req = origin => new Request("http://localhost:7070/rpc", { headers: origin === undefined ? {} : { origin } });
    expect(originAllowed(req(undefined), 7070)).toBe(true);
    expect(originAllowed(req("http://localhost:7070"), 7070)).toBe(true);
    expect(originAllowed(req("http://127.0.0.1:7070"), 7070)).toBe(true);
    expect(originAllowed(req("http://localhost:7071"), 7070)).toBe(false);
    expect(originAllowed(req("null"), 7070)).toBe(false);
    expect(originAllowed(req("https://evil.example"), 7070)).toBe(false);
  });

  test("GreeterSecret rejects short, missing and mismatched secrets", async () => {
    const short = join(root, "short");
    await writeFile(short, "abc\n");
    expect(await new GreeterSecret({ path: short }).matches("abc")).toBe(false);
    expect(await new GreeterSecret({ path: join(root, "absent") }).matches(SECRET)).toBe(false);
    const good = new GreeterSecret({ path: join(root, "greeter-secret") });
    expect(await good.matches(SECRET)).toBe(true);
    expect(await good.matches(SECRET.slice(1))).toBe(false);
    expect(await readFile(join(root, "greeter-secret"), "utf8")).toContain(SECRET);
  });
});

describe("system pages belong to the system origin only", () => {
  // One path per branch of GatewayServer.fetch(); a new route prefix joins this list.
  const ROUTES = ["/", "/desktop", "/desktop?overlay=OsBrowserNewTab", "/settings", "/terminal", "/login", "/index.html", "/api/health", "/healthz",
    "/logo.png", "/assets/icons?name=x", "/core/x.js", "/app-packages/calculator/src/client/x.js", "/app-sdk/index.js", "/node_modules/x.js",
    "/experience-host/x.html", "/experience-project/p/x.html", "/experience-asset-cache/00", "/api/chat/media/x", "/api/blobs/x", "/api/contacts/photo/x",
    "/api/files/stream?path=/x", "/api/media/stream?path=/x", "/api/studio/preview/a/b.html", "/apps/x/", "/rpc", "/anything-else"];
  const get = async (route, host, headers = {}) => gateway.fetch(new Request(`http://${host}${route}`, {
    headers: { cookie: `appmage_session=${await liveToken()}`, ...headers },
  }));

  test("every route answers only the gateway's own names and port", async () => {
    for (const route of ROUTES) {
      for (const host of ["example.test:7070", "localhost.example.test:7070", "0.0.0.0:7070", "192.168.1.5:7070", "localhost:8080", "localhost", "mybox.local:7070"]) {
        proxied = null;
        expect(`${route} ${host} ${(await get(route, host)).status}`).toBe(`${route} ${host} 404`);
        expect(proxied).toBeNull();
      }
    }
    for (const host of ["localhost:7070", "127.0.0.1:7070", "[::1]:7070"]) expect((await get("/desktop", host)).status).toBe(200);
  });

  test("no route opens for a page load that another site started", async () => {
    const pages = ROUTES.filter(route => !["/api/health", "/healthz"].includes(route));
    for (const route of pages) {
      for (const site of ["cross-site", "same-site"]) {
        for (const how of [{ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, { "sec-fetch-dest": "object" }]) {
          proxied = null;
          expect(`${route} ${(await get(route, "localhost:7070", { "sec-fetch-site": site, ...how })).status}`).toBe(`${route} 403`);
          expect(proxied).toBeNull();
        }
      }
    }
  });

  test("the shell, the system's own pages and their sandboxed frames keep working", async () => {
    for (const site of ["none", "same-origin"]) {
      const page = await get("/settings", "localhost:7070", { "sec-fetch-site": site, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
      expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    }
    // A sandboxed frame has an origin of its own, so its pictures and scripts arrive as cross-site.
    const picture = await get("/api/files/stream?path=/x", "localhost:7070", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" });
    expect(picture.status).toBe(200);
  });

  test("files found by the caller's uid go to first-party pages only", async () => {
    callerUid = me.uid;
    for (const route of ["/api/chat/media/x.jpg", "/api/blobs/x", "/api/contacts/photo/x.jpg"]) {
      expect((await get(route, "localhost:7070", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" })).status).toBe(403);
    }
  });
});
