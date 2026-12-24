import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { ensureSecret } from "../support/session-secret.js";
import { SessionSecrets } from "../../src/gateway/CallerIdentity.js";
import { SessionRouter } from "../../src/gateway/SessionRouter.js";
import { AppRegistry } from "../../src/gateway/AppRegistry.js";
import { CapabilityVerifier } from "../../src/gateway/CapabilityVerifier.js";
import { createSessionRuntime, authenticateGatewayIdentity } from "../../src/session/main.js";
import { RawTransportServer } from "../../src/session/RawTransportServer.js";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { BaseRpc } from "../../src/runtime-kit/BaseRpc.js";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { account } from "../account.js";

// Exercise the real gateway, identity validator, transport and RPC router, not
// hardware/service discovery on the host. Native login and Wi-Fi remain
// installed-system tests; this probe cannot reach rootctl, user homes or radios.
class LoginProbeRpc extends BaseRpc {
  async inspect(params, context) {
    return { marker: params.marker, uid: context.identity.osUser.uid,
      userId: context.identity.userId, appId: context.identity.appId };
  }
}

function socketEvent(socket, name) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener(name, finish);
      socket.removeEventListener("error", fail);
    };
    const finish = event => { cleanup(); resolve(event); };
    const fail = () => { cleanup(); reject(new Error(`WebSocket ${name} failed`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`WebSocket ${name} timed out`)); }, 3000);
    socket.addEventListener(name, finish, { once: true });
    socket.addEventListener("error", fail, { once: true });
  });
}

function rpc(socket, id, params) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      socket.removeEventListener("close", fail);
      socket.removeEventListener("error", fail);
    };
    const fail = () => { cleanup(); reject(new Error("RPC connection closed")); };
    const receive = event => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      cleanup(); resolve(message);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error("RPC response timed out")); }, 3000);
    socket.addEventListener("message", receive);
    socket.addEventListener("close", fail, { once: true });
    socket.addEventListener("error", fail, { once: true });
    socket.send(JSON.stringify({ v: 1, type: "request", id, method: "LoginProbeRpc.inspect", params }));
  });
}

describe("gateway-session-login integration", () => {
  let root;
  let verifier;
  let sessions;
  let gateway;
  let gatewayServerInstance;
  let sessionRuntimeServer;
  let rawTransportServer;
  let client;
  const priorEnvironment = new Map(["APPMAGE_GREETER_TOKEN_SECRET", "APPMAGE_GATEWAY_USER"]
    .map(key => [key, process.env[key]]));
  const now = 1_700_000_000_000;


  beforeAll(async () => {
    // 1. Create a temporary directory structure for the test sockets/data
    root = await mkdtemp(join(tmpdir(), "gateway-session-login-"));
    await mkdir(join(root, "assets"), { recursive: true });
    await mkdir(join(root, "sessions"), { recursive: true });

    // 2. Set up Gateway Server
    verifier = new CapabilityVerifier(Buffer.alloc(32, 9), { clock: () => now });
    sessions = new SessionRouter({
      socketRoot: join(root, "sessions"),
      authenticate: async (token) => {
        const decoded = verifier.verify(token);
        if (!decoded) return null;
        return {
          uid: decoded.uid,
          user: decoded.user,
          userId: decoded.userId,
          appId: decoded.appId
        };
      }
    });
    sessions.verifier = verifier;

    gateway = new GatewayServer({
      coreAssets: join(root, "assets"),
      loginAssets: join(root, "assets"),
      registry: new AppRegistry(),
      sessions,
      sessionSecrets: new SessionSecrets({ root: join(root, "session-secrets") })
    });

    process.env.APPMAGE_GREETER_TOKEN_SECRET = "test-greeter-secret";
    process.env.APPMAGE_GATEWAY_USER = ""; // Avoid triggering real setfacl

    // Start gateway server on a random free port
    gatewayServerInstance = gateway.listen({ hostname: "127.0.0.1", port: 0 });
  });

  afterAll(async () => {
    for (const [key, value] of priorEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    client?.close();

    if (rawTransportServer) {
      rawTransportServer.stop();
    }
    if (sessionRuntimeServer) {
      await sessionRuntimeServer.stop();
    }
    if (gatewayServerInstance) {
      gatewayServerInstance.stop();
    }
    await rm(root, { recursive: true, force: true });
  });

  test("full user login, session startup, and RPC interaction lifecycle", async () => {
    const gatewayPort = gatewayServerInstance.port;
    const testUsername = account().username;
    const testUid = process.getuid ? process.getuid() : 1000;

    // 1. Client calls AuthRpc.issueGreetdSessionToken on the gateway, as the account itself: with
    // the session secret only that account can read.
    const secrets = gateway.sessionSecrets;
    await ensureSecret(secrets.root, testUid);
    const loginRequestPayload = {
      v: 1,
      id: 101,
      method: "AuthRpc.issueGreetdSessionToken",
      params: {
        username: testUsername,
        greeterSecret: "test-greeter-secret",
        sessionSecret: (await readFile(secrets.file(testUid), "utf8")).trim()
      }
    };

    const tokenResponse = await fetch(`http://127.0.0.1:${gatewayPort}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(loginRequestPayload)
    });

    expect(tokenResponse.status).toBe(200);
    const tokenResult = await tokenResponse.json();
    expect(tokenResult.type).toBe("result");
    expect(tokenResult.result.success).toBe(true);
    const sessionToken = tokenResult.result.sessionToken;
    expect(sessionToken).toBeDefined();

    // 2. Gateway verified credentials and issued a token
    const decoded = verifier.verify(sessionToken);
    expect(decoded).not.toBeNull();
    expect(decoded.user).toBe(testUsername);
    expect(decoded.uid).toBe(String(testUid));

    // 3. Systemd mock starts user session runtime
    const userSessionDir = join(root, "sessions", String(testUid));
    await mkdir(userSessionDir, { recursive: true });

    const socketPath = join(userSessionDir, "runtime.sock");
    const transportSocketPath = join(userSessionDir, "transport.sock");

    const registry = new ServiceRegistry();
    const lifecycle = [];
    registry.registerService("LoginProbeLifecycle", class {
      async initialize() { lifecycle.push("start"); }
      async destroy() { lifecycle.push("stop"); }
    }, { eager: true });
    registry.registerRpc(LoginProbeRpc, {
      inspect: { permission: "probe:read", schema: value => typeof value?.marker === "string" },
    });
    sessionRuntimeServer = await createSessionRuntime({
      socketPath,
      registry,
      logger: { log() {}, info() {}, warn() {}, error() {} } // Quiet logs
    });
    await sessionRuntimeServer.listen();

    rawTransportServer = new RawTransportServer({
      socketPath: transportSocketPath,
      sessionServer: sessionRuntimeServer,
      authenticateIdentity: authenticateGatewayIdentity,
      gatewayUser: "", // bypass setfacl
      logger: { log() {}, info() {}, warn() {}, error() {} }
    });
    await rawTransportServer.listen();
    expect(lifecycle).toEqual(["start"]);

    // 4. Authenticated client connects to /runtime via WebSocket using the capability token
    const wsUrl = `ws://127.0.0.1:${gatewayPort}/runtime`;
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${sessionToken}`
      }
    });
    client = ws;

    // Wait for the WebSocket connection to establish
    await socketEvent(ws, "open");

    expect(ws.readyState).toBe(WebSocket.OPEN);

    // 5. Invalid input is rejected by the real router, then the same authenticated
    // connection remains usable with its original trusted user identity.
    const rejected = await rpc(ws, 201, { marker: 42 });
    expect(rejected.type).toBe("error");
    expect(rejected.error.code).toBe("INVALID_PARAMS");
    const rpcResponse = await rpc(ws, 202, { marker: "authenticated-roundtrip" });

    expect(rpcResponse.id).toBe(202);
    expect(rpcResponse.type).toBe("result");
    expect(rpcResponse.result).toEqual({ marker: "authenticated-roundtrip", uid: testUid,
      userId: `unix:${testUid}`, appId: decoded.appId });

    // Close the WebSocket connection cleanly
    const closed = socketEvent(ws, "close");
    ws.close();
    await closed;
    rawTransportServer.stop();
    rawTransportServer = null;
    await sessionRuntimeServer.stop();
    sessionRuntimeServer = null;
    expect(lifecycle).toEqual(["start", "stop"]);
  });
});
