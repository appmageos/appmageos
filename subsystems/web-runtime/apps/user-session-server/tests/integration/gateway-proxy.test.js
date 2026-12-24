import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AppRegistry } from "../../src/gateway/AppRegistry.js";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { SessionRouter } from "../../src/gateway/SessionRouter.js";

let root;
let gateway;
let caller = null;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "appmage-gateway-"));
  const assets = join(root, "assets");
  const userDir = join(root, "sessions", "1000");
  await mkdir(assets);
  await mkdir(userDir, { recursive: true });
  await writeFile(join(assets, "index.html"), "login");
  await writeFile(join(root, "passwd"), "root:x:0:0::/root:/bin/bash\ngreeter:x:961:961::/:/usr/bin/nologin\n");
  gateway = new GatewayServer({
    coreAssets: assets,
    loginAssets: assets,
    registry: new AppRegistry(),
    peerUid: async () => caller,
    sessions: new SessionRouter({
      socketRoot: join(root, "sessions"),
      passwdPath: join(root, "passwd"),
      authenticate: token => token === "valid" ? { uid: 1000, user: "ada", appId: "core" } : null,
    }),
    proxy: async (request, endpoint, identity) => Response.json({
      path: new URL(request.url).pathname,
      endpoint,
      uid: identity.uid,
      spoofed: identity.user,
      body: request.body ? await request.text() : "",
    }),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("gateway proxy", () => {
  beforeEach(() => { caller = null; });

  test("serves public login and health without a session", async () => {
    expect(await (await gateway.fetch(new Request("http://localhost:7070/login"))).text()).toBe("login");
    expect((await gateway.fetch(new Request("http://localhost:7070/healthz"))).status).toBe(200);
  });

  test("routes login-screen runtime traffic to the greeter socket", async () => {
    caller = 961; // the kernel's word, not the address
    const response = await gateway.fetch(new Request("http://localhost:7070/rpc?originPath=/login"));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.path).toBe("/rpc");
    expect(result.spoofed).toBe("greeter");
    expect(result.uid).toBe("961");
  });

  test("refuses unauthenticated runtime traffic that is not the login screen", async () => {
    const response = await gateway.fetch(new Request("http://localhost:7070/rpc"));
    expect(response.status).toBe(401);
  });

  test("streams requests to the UID socket and replaces spoofed identity", async () => {
    const request = new Request("http://localhost:7070/rpc", {
      method: "POST",
      headers: { authorization: "Bearer valid", "x-appmage-uid": "0", "x-appmage-user": "root" },
      body: "payload",
    });
    const response = await gateway.fetch(request);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.path).toBe("/rpc");
    expect(result.endpoint).toEndWith("/sessions/1000/runtime.sock");
    expect(result.uid).toBe("1000");
    expect(result.spoofed).toBe("ada");
    expect(result.body).toBe("payload");
  });

  test("does not expose a client-controlled proxy destination", async () => {
    const response = await gateway.fetch(new Request("http://localhost:7070/apps/not-registered/http://evil", {
      headers: { authorization: "Bearer valid" },
    }));
    expect(response.status).toBe(404);
  });

  test("does not let a capability cross application boundaries", async () => {
    const isolated = new GatewayServer({
      coreAssets: join(root, "assets"), loginAssets: join(root, "assets"),
      registry: new AppRegistry({ editor: { mode: "proxy", socket: "/registered/editor.sock" } }),
      sessions: gateway.sessions,
      proxy: async () => { throw new Error("must not proxy"); },
    });
    const response = await isolated.fetch(new Request("http://localhost:7070/apps/editor/rpc", {
      headers: { authorization: "Bearer valid" },
    }));
    expect(response.status).toBe(403);
  });
});
