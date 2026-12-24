import { describe, expect, test, mock, beforeAll, afterAll } from "bun:test";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { SessionRouter } from "../../src/gateway/SessionRouter.js";
import { AppRegistry } from "../../src/gateway/AppRegistry.js";
import { CapabilityVerifier } from "../../src/gateway/CapabilityVerifier.js";
import { SessionServer } from "../../src/session/SessionServer.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { account } from "../account.js";

describe("gateway and session additions", () => {
  let root;
  let verifier;
  let sessions;
  let gateway;
  const now = 1_750_000_000_000;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "appmage-additions-"));
    verifier = new CapabilityVerifier(Buffer.alloc(32, 7), { clock: () => now });
    await writeFile(join(root, "passwd"), "greeter:x:961:961::/:/usr/bin/nologin\n");
    sessions = new SessionRouter({
      socketRoot: join(root, "sessions"),
      passwdPath: join(root, "passwd"),
      authenticate: token => token === "valid" ? { uid: 1000, user: "ada", appId: "core" } : null,
    });
    sessions.verifier = verifier;

    gateway = new GatewayServer({
      coreAssets: join(root, "assets"),
      loginAssets: join(root, "assets"),
      registry: new AppRegistry(),
      sessions,
      proxy: async () => new Response("proxied"),
      // The greeter account (uid 961) after PAM, holding the per-boot secret.
      peerUid: async () => 961,
      greeterSecret: { matches: async value => value === "test-greeter-secret" },
    });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("GatewayServer responds to /api/health", async () => {
    const response = await gateway.fetch(new Request("http://localhost:7070/api/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", ready: true, appId: "com.appmage.core" });
  });

  test("GatewayServer intercepts AuthRpc.issueGreetdSessionToken and issues a token", async () => {
    const username = account().username;
    const body = {
      v: 1,
      id: 42,
      method: "AuthRpc.issueGreetdSessionToken",
      params: {
        username,
        greeterSecret: "test-greeter-secret"
      }
    };

    const response = await gateway.fetch(new Request("http://localhost:7070/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }));

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.id).toBe(42);
    expect(json.type).toBe("result");
    expect(json.result.success).toBe(true);
    expect(json.result.sessionToken).toBeDefined();
    expect(json.result.user.username).toBe(username);
    expect(json.result.user.roles).toContain("os:user");

    // Verify the issued token using verifier
    const decoded = verifier.verify(json.result.sessionToken);
    expect(decoded).not.toBeNull();
    expect(decoded.user).toBe(username);
    expect(decoded.appId).toBe("user-session-server");
  });

  test("GatewayServer rejects AuthRpc.issueGreetdSessionToken with wrong secret", async () => {
    const body = {
      v: 1,
      id: 43,
      method: "AuthRpc.issueGreetdSessionToken",
      params: {
        username: account().username,
        greeterSecret: "wrong-secret"
      }
    };

    const response = await gateway.fetch(new Request("http://localhost:7070/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }));

    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.type).toBe("error");
    expect(json.error.code).toBe("UNAUTHORIZED");
  });

  test("expired capabilities renew only for the active login generation and runtime socket", async () => {
    const uid = 1000;
    const sessionId = "login-generation-1";
    const sessionDir = join(root, "sessions", String(uid));
    const socketPath = join(sessionDir, "runtime.sock");
    await mkdir(sessionDir, { recursive: true });
    const runtime = createServer();
    await new Promise((resolve, reject) => runtime.listen(socketPath, resolve).once("error", reject));
    try {
      await sessions.activateCapability({ uid, sessionId });
      const expired = verifier.issue({ uid, user: "ada", appId: "core", sessionId, expiresAt: now - 1 });
      const renewed = await sessions.refreshCapability(new Request("http://localhost:7070/api/session/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${expired}` },
      }), now + 60_000);
      expect(verifier.verify(renewed.token)?.sessionId).toBe(sessionId);

      const response = await gateway.fetch(new Request("http://localhost:7070/api/session/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${expired}` },
      }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("set-cookie")).toContain("appmage_session=");
      // Page script cannot read it, and another site's request does not carry it.
      expect(response.headers.get("set-cookie")).toContain("HttpOnly");
      expect(response.headers.get("set-cookie")).toContain("SameSite=Strict");
      expect((await response.json()).sessionToken).toBeDefined();

      // A page is known by that cookie. It is renewed, and the token is not in the answer.
      const page = await gateway.fetch(new Request("http://localhost:7070/api/session/refresh", {
        method: "POST",
        headers: { cookie: `appmage_session=${encodeURIComponent(expired)}` },
      }));
      expect(page.status).toBe(200);
      expect(page.headers.get("set-cookie")).toContain("appmage_session=");
      expect(Object.keys(await page.json()).sort()).toEqual(["expiresIn", "success", "uid"]);

      await sessions.activateCapability({ uid, sessionId: "login-generation-2" });
      await expect(sessions.refreshCapability(new Request("http://localhost:7070/api/session/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${expired}` },
      }), now + 60_000)).rejects.toMatchObject({ status: 401 });
    } finally {
      await new Promise(resolve => runtime.close(resolve));
    }
  });

  test("a live login whose runtime is restarting gets 503, not a session rejection", async () => {
    const uid = 1001;
    const sessionId = "login-generation-736";
    await sessions.activateCapability({ uid, sessionId });
    const token = verifier.issue({ uid, user: "ada", appId: "core", sessionId, expiresAt: now + 60_000 });
    const request = () => new Request("http://localhost:7070/api/session/refresh", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    // No runtime socket: user-session-server@1001 is between stop and listen.
    await expect(sessions.refreshCapability(request(), now + 60_000)).rejects.toMatchObject({ status: 503, code: "RUNTIME_UNAVAILABLE" });
    const response = await gateway.fetch(request());
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("RUNTIME_UNAVAILABLE");
  });

  test("production SessionServer remains resident with zero browser connections", async () => {
    let timeoutCallback = null;
    let timeoutDelay = null;
    const originalTimeout = global.setTimeout;
    
    // Stub global.setTimeout to intercept the grace period timer
    global.setTimeout = (cb, delay) => {
      if (delay === 300000 || delay === 30000) {
        timeoutCallback = cb;
        timeoutDelay = delay;
        return 999; // dummy timer ID
      }
      return originalTimeout(cb, delay);
    };

    const prevEnv = process.env.NODE_ENV;
    try {
      const server = new SessionServer({
        socketPath: join(root, "session-test.sock"),
        authenticate: () => null,
      });

      process.env.NODE_ENV = "production";

      await server.listen();

      expect(timeoutCallback).toBeNull();
      expect(timeoutDelay).toBeNull();

      await server.stop();
    } finally {
      process.env.NODE_ENV = prevEnv;
      global.setTimeout = originalTimeout;
    }
  });
});
