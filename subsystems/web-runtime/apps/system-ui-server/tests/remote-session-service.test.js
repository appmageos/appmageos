import test from "node:test";
import assert from "node:assert/strict";
import RemoteSessionService from "../src/server/services/RemoteSessionService.js";

test("RemoteSessionService delegates lifecycle to rootd and tracks sessions", async () => {
  const calls = [];
  const fakeRoot = {
    async RemoteSessionCreate(raw) {
      const descriptor = JSON.parse(raw);
      calls.push(["create", descriptor]);
      return JSON.stringify({
        ok: true,
        state: "media-starting",
        sessionId: descriptor.sessionId,
        workerSocket: `/tmp/${descriptor.sessionId}.sock`,
        descriptorPath: `/tmp/${descriptor.sessionId}.json`,
        mediaUnit: `appmage-remote-media@${descriptor.sessionId}.service`
      });
    },
    async RemoteSessionResize(sessionId, raw) {
      calls.push(["resize", sessionId, JSON.parse(raw)]);
      return JSON.stringify({ ok: true });
    },
    async RemoteSessionClose(sessionId) {
      calls.push(["close", sessionId]);
      return JSON.stringify({ ok: true });
    },
    async RemoteSessionList() {
      return JSON.stringify({ ok: true, sessions: [] });
    }
  };

  const registry = {
    sessions: new Map(),
    async initialize() {},
    get(id) { return this.sessions.get(id) || null; },
    list() { return [...this.sessions.values()]; },
    async upsert(session) { this.sessions.set(session.sessionId, session); return session; },
    async patch(id, patch) {
      const next = { ...this.get(id), ...patch };
      this.sessions.set(id, next);
      return next;
    },
    async remove(id) { this.sessions.delete(id); }
  };

  const service = new RemoteSessionService({ getContextManager: () => null }, {
    fakeRoot,
    registry,
    signalingBridge: { async sendToWorker() { return { ok: true }; } }
  });
  await service.initialize();

  const created = await service.requestSession({
    sessionId: "session-a",
    username: "appmage",
    displayTarget: { cssWidth: 1400, cssHeight: 900, devicePixelRatio: 1 }
  });
  assert.equal(created.ok, true);
  assert.equal(created.sessionId, "session-a");
  assert.equal(service.listActive().length, 1);

  await service.resizeSession("session-a", { cssWidth: 800, cssHeight: 600 });
  await service.closeSession("session-a");
  assert.equal(service.listActive().length, 0);
  assert.deepEqual(calls.map(call => call[0]), ["create", "resize", "close"]);
});

test("a session that Root1 could not end stays listed, and nobody is told that it is closed", async () => {
  const sessions = new Map([["s1", { sessionId: "s1", mode: "shadow", state: "media-running" }]]);
  const registry = { async initialize() {}, get: (id) => sessions.get(id) || null, list: () => [...sessions.values()],
    async patch(id, p) { sessions.set(id, { ...sessions.get(id), ...p }); }, async remove(id) { sessions.delete(id); } };
  let ends = false;
  const fakeRoot = { async RemoteSessionList() { return JSON.stringify({ ok: true, sessions: [] }); },
    async RemoteSessionClose() { if (!ends) throw new Error("The remote session could not be ended. It is still open."); return JSON.stringify({ ok: true }); } };
  const service = new RemoteSessionService({ getContextManager: () => null }, { fakeRoot, registry, signalingBridge: { async sendToWorker() {} } });
  await service.initialize();
  await assert.rejects(service.closeSession("s1"), /still open/u);
  assert.deepEqual(service.listActive().map((s) => [s.sessionId, s.state]), [["s1", "media-running"]]);
  ends = true;
  assert.deepEqual(await service.closeSession("s1"), { ok: true });
  assert.deepEqual(service.listActive(), []);
});

test("RemoteSessionService does not initialize remote runtime for system users", async () => {
  let initialized = false;
  const registry = {
    async initialize() { initialized = true; },
    list() { return []; }
  };

  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 965,
    registry,
    signalingBridge: { async sendToWorker() { return { ok: true }; } }
  });

  await service.initialize();
  assert.equal(initialized, false);
  assert.deepEqual(service.listActive(), []);
  await assert.rejects(
    () => service.requestSession({ sessionId: "blocked" }),
    /unavailable for system uid=965/
  );
});

test("RemoteSessionService permits the dedicated machine agent system user", async () => {
  let initialized = false;
  const registry = {
    async initialize() { initialized = true; },
    list() { return []; }
  };
  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 959,
    allowSystemUser: true,
    registry,
    signalingBridge: { async sendToWorker() { return { ok: true }; } }
  });

  await service.initialize();
  assert.equal(initialized, true);
  assert.deepEqual(service.listActive(), []);
});

test("virtual sessions reach rootd without a preselected OS identity", async () => {
  let descriptor;
  const registry = {
    sessions: new Map(),
    async initialize() {},
    get(id) { return this.sessions.get(id) || null; },
    list() { return [...this.sessions.values()]; },
    async upsert(value) { this.sessions.set(value.sessionId, value); return value; },
    async patch(id, patch) {
      const value = { ...this.get(id), ...patch };
      this.sessions.set(id, value);
      return value;
    }
  };
  const fakeRoot = {
    async RemoteSessionCreate(raw) {
      descriptor = JSON.parse(raw);
      return JSON.stringify({ ok: true, state: "media-starting" });
    }
  };
  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 959,
    allowSystemUser: true,
    fakeRoot,
    registry,
    signalingBridge: { async sendToWorker() { return { ok: true }; } }
  });
  await service.initialize();
  await service.requestSession({ sessionId: "private-a", mode: "virtual" });
  assert.equal(descriptor.mode, "virtual");
  assert.equal(descriptor.username, null);
});

test("a shared screen reaches rootd with the named user and the login-screen right; a refusal leaves no session", async () => {
  let descriptor;
  const registry = {
    sessions: new Map(),
    async initialize() {},
    get(id) { return this.sessions.get(id) || null; },
    list() { return [...this.sessions.values()]; },
    async upsert(value) { this.sessions.set(value.sessionId, value); return value; },
    async patch(id, patch) {
      const value = { ...this.get(id), ...patch };
      this.sessions.set(id, value);
      return value;
    }
  };
  const fakeRoot = {
    async RemoteSessionCreate(raw) {
      descriptor = JSON.parse(raw);
      return JSON.stringify({ ok: true, state: "media-starting", consoleState: "login_screen" });
    },
    async RemoteSessionReconnect(raw) {
      return JSON.stringify({ ok: true, state: "media-restarting" });
    }
  };
  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 959,
    allowSystemUser: true,
    fakeRoot,
    registry,
    signalingBridge: { async sendToWorker() { return { ok: true }; } }
  });
  await service.initialize();
  const res = await service.requestSession({ sessionId: "shadow-greeter", mode: "shadow", username: "ann", allowLoginScreen: true });
  assert.equal(descriptor.mode, "shadow");
  assert.equal(descriptor.username, "ann");
  assert.equal(descriptor.allowLoginScreen, true);
  assert.equal(res.ok, true);
  for (const request of [{ mode: "shadow" }, { mode: "shadow", allowLoginScreen: "true" }, { mode: "virtual", allowLoginScreen: true }]) {
    await service.requestSession({ sessionId: `other-${request.mode}-${request.allowLoginScreen}`, username: "ann", ...request });
    assert.equal("allowLoginScreen" in descriptor, false);
  }
  const create = fakeRoot.RemoteSessionCreate;
  fakeRoot.RemoteSessionCreate = async () => {
    throw Object.assign(new Error("Refused: someone else is signed in at this computer's screen."), { type: "org.appmage.Root1.Error.SomeoneElseAtScreen" });
  };
  await assert.rejects(service.requestSession({ sessionId: "refused", mode: "shadow", username: "ann", allowLoginScreen: true }), { code: "SOMEONE_ELSE_AT_SCREEN", message: /someone else is signed in/u });
  assert.equal(service.listActive().some((session) => session.sessionId === "refused"), false);
  fakeRoot.RemoteSessionCreate = create;

  const reconn = await service.reconnectSession({ sessionId: "shadow-greeter", signalingToken: "token-123" });
  assert.equal(reconn.ok, true);
});


// Restarting the remote-access agent (an update, a sync, a crash) closed every active session in its
// shutdown and systemd wiped its registry, so a viewer could never rejoin and fell into a reconnect
// loop (2026-12-04). The media workers are their own systemd units; the next agent adopts them.
test("RemoteSessionService keeps live sessions when its process stops, for the next instance", async () => {
  const calls = [];
  const fakeRoot = {
    async RemoteSessionCreate(raw) { const d = JSON.parse(raw); return JSON.stringify({ ok: true, state: "media-starting", sessionId: d.sessionId }); },
    async RemoteSessionClose(id) { calls.push(["close", id]); return JSON.stringify({ ok: true }); },
    async RemoteSessionList() { return JSON.stringify({ ok: true, sessions: [] }); },
  };
  const sessions = new Map();
  const registry = {
    async initialize() {},
    get(id) { return sessions.get(id) || null; },
    list() { return [...sessions.values()]; },
    async upsert(s) { sessions.set(s.sessionId, s); return s; },
    async patch(id, p) { const n = { ...sessions.get(id), ...p }; sessions.set(id, n); return n; },
    async remove(id) { sessions.delete(id); },
  };
  const make = () => new RemoteSessionService({ getContextManager: () => null }, { fakeRoot, registry, signalingBridge: { async sendToWorker() { return { ok: true }; } } });
  const first = make();
  await first.initialize();
  await first.requestSession({ sessionId: "live-1", username: "appmage", displayTarget: { cssWidth: 1280, cssHeight: 800, devicePixelRatio: 1 } });
  await first.destroy();
  assert.deepEqual(calls, [], "stopping the agent does not close the session");
  const next = make();
  await next.initialize();
  assert.deepEqual(next.listActive().map((s) => s.sessionId), ["live-1"]);
});

// A reconnect hands Root1 the whole request: whether the worker can be rejoined, and the fresh
// signaling token for a worker that must restart (it used to pass the session ID only).
test("RemoteSessionService passes the rejoin request and fresh token to Root1", async () => {
  const seen = [];
  const sessions = new Map([["s1", { sessionId: "s1", mode: "shadow", state: "media-running" }]]);
  const registry = {
    async initialize() {},
    get(id) { return sessions.get(id) || null; },
    list() { return [...sessions.values()]; },
    async upsert(s) { sessions.set(s.sessionId, s); return s; },
    async patch(id, p) { const n = { ...sessions.get(id), ...p }; sessions.set(id, n); return n; },
    async remove(id) { sessions.delete(id); },
  };
  const fakeRoot = {
    async RemoteSessionReconnect(raw) { seen.push(raw); return JSON.stringify({ ok: true, sessionId: "s1", state: "media-rejoined", mode: "shadow" }); },
    async RemoteSessionList() { return JSON.stringify({ ok: true, sessions: [] }); },
  };
  const service = new RemoteSessionService({ getContextManager: () => null }, { fakeRoot, registry, signalingBridge: { async sendToWorker() { return { ok: true }; } } });
  await service.initialize();
  const turnServer = { urls: ["turn:edge.test"], username: "fresh", credential: "new" };
  const result = await service.reconnectSession({ sessionId: "s1", signalingToken: "tok", rejoin: true, turnServer });
  assert.deepEqual(JSON.parse(seen[0]), { sessionId: "s1", signalingToken: "tok", rejoin: true, turnServer });
  assert.equal(result.state, "media-rejoined");
});

// VM consoles run in the shared streamd daemon; Root1 knows nothing of them. A reconnect went to
// Root1, got "not found", and the manager ended the session (2026-12-04, review M2).
function vmService(daemon) {
  const registry = {
    sessions: new Map(),
    async initialize() {},
    get(id) { return this.sessions.get(id) || null; },
    list() { return [...this.sessions.values()]; },
    async upsert(session) { this.sessions.set(session.sessionId, session); return session; },
    async patch(id, patch) { const next = { ...this.get(id), ...patch }; this.sessions.set(id, next); return next; },
    async remove(id) { this.sessions.delete(id); }
  };
  const rootCalls = [];
  const fakeRoot = new Proxy({}, { get: (_, name) => async (...args) => { rootCalls.push(name); throw new Error("Remote session not found"); } });
  const service = new RemoteSessionService({ getContextManager: () => null }, { fakeRoot, registry, signalingBridge: { async sendToWorker() {} } });
  service._sendStreamdControl = async (method, params) => daemon(method, params);
  return { service, rootCalls };
}

test("a VM console reconnect rejoins the daemon's live stream without Root1", async () => {
  const calls = [];
  const { service, rootCalls } = vmService((method, params) => {
    calls.push(method);
    if (method === "StreamControl:GetSession") return { sessionId: params.sessionId, state: "connected" };
    return { state: "ready" };
  });
  await service.initialize();
  await service.requestSession({ sessionId: "vm-1", mode: "vm", vmName: "win11", signalingToken: "t1", agentManagerUrl: "https://relay.test" });
  const result = await service.reconnectSession({ sessionId: "vm-1", rejoin: true });
  assert.equal(result.state, "media-rejoined");
  assert.deepEqual(rootCalls, []);
  assert.deepEqual(calls, ["StreamControl:CreateSession", "StreamControl:GetSession"]);
});

test("a VM console whose stream failed is recreated with the fresh token", async () => {
  const calls = [];
  const { service } = vmService((method, params) => {
    calls.push([method, params]);
    if (method === "StreamControl:GetSession") return { sessionId: params.sessionId, state: "failed" };
    return { state: "ready" };
  });
  await service.initialize();
  await service.requestSession({ sessionId: "vm-1", mode: "vm", vmName: "win11", signalingToken: "t1", agentManagerUrl: "https://relay.test" });
  const turnServer = { urls: ["turn:edge.test"], username: "fresh", credential: "new" };
  const result = await service.reconnectSession({ sessionId: "vm-1", rejoin: true, signalingToken: "t2", turnServer });
  assert.deepEqual(calls.at(-1)[1].iceServers, [turnServer]);
  assert.equal(result.state, "media-restarting");
  assert.deepEqual(calls.map(([m]) => m), ["StreamControl:CreateSession", "StreamControl:GetSession", "StreamControl:CloseSession", "StreamControl:CreateSession"]);
  assert.equal(calls.at(-1)[1].signalingToken, "t2");
  assert.equal(calls.at(-1)[1].sourceConfig.spiceSocket, "/run/incus/win11/qemu.spice");
});

test("a VM console refuses a name that is not a plain Incus instance name", async () => {
  const calls = [];
  const { service } = vmService((method, params) => { calls.push([method, params]); return { state: "ready" }; });
  await service.initialize();
  await assert.rejects(service.requestSession({ sessionId: "vm-none", mode: "vm", vmName: "win11", signalingToken: "t1" }), /address of its relay/); // never a default address
  for (const vmName of ["../../run/user/1000", "a/b", "..", "-x"]) {
    await assert.rejects(service.requestSession({ sessionId: `vm-${calls.length}`, mode: "vm", vmName, signalingToken: "t1" }), /Invalid virtual machine name/);
  }
  assert.deepEqual(calls, []);
});

test("P4-TURN-2: a VM console's stream gets every edge's TURN and STUN the portal handed out, nothing else", async () => {
  const calls = [];
  const { service } = vmService((method, params) => { calls.push([method, params]); return { state: "ready" }; });
  await service.initialize();
  const turnServer = { urls: ["turn:e1.edge.test:3478", "turn:e2.edge.test:3478"], stun: ["stun:e1.edge.test:3478", "stun:e2.edge.test:3478"], username: "u", credential: "c" };
  await service.requestSession({ sessionId: "vm-f4", mode: "vm", vmName: "win11", signalingToken: "t1", agentManagerUrl: "https://relay.test", turnServer });
  assert.deepEqual(calls[0][1].iceServers, [{ urls: turnServer.stun }, { urls: turnServer.urls, username: "u", credential: "c" }]);
  // No `url` form, no string form, no default server.
  await service.requestSession({ sessionId: "vm-f4b", mode: "vm", vmName: "win11", signalingToken: "t1", agentManagerUrl: "https://relay.test", turnServer: { url: "turn:old.test:3478", username: "u", credential: "c" } });
  assert.deepEqual(calls.at(-1)[1].iceServers, []);
  await service.requestSession({ sessionId: "vm-f4c", mode: "vm", vmName: "win11", signalingToken: "t1", agentManagerUrl: "https://relay.test" });
  assert.deepEqual(calls.at(-1)[1].iceServers, []);
});

test("a session kind this version does not know is refused, not opened as a private desktop", async () => {
  const created = [];
  const sessions = new Map();
  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 959,
    allowSystemUser: true,
    fakeRoot: { async RemoteSessionCreate(raw) { created.push(JSON.parse(raw)); return JSON.stringify({ ok: true, state: "media-starting" }); } },
    registry: {
      async initialize() {},
      get: (id) => sessions.get(id) || null,
      list: () => [...sessions.values()],
      async upsert(s) { sessions.set(s.sessionId, s); return s; },
      async patch(id, p) { const n = { ...sessions.get(id), ...p }; sessions.set(id, n); return n; },
    },
    signalingBridge: { async sendToWorker() { return { ok: true }; } },
  });
  await service.initialize();
  for (const mode of ["something-new", "Shadow", "", 7, ["shadow"], "constructor"]) {
    await assert.rejects(service.requestSession({ sessionId: "s-unknown", mode, username: "appmage" }), { code: "REMOTE_SESSION_MODE_UNSUPPORTED" });
  }
  assert.deepEqual(created, [], "nothing was opened");
  assert.equal(sessions.size, 0, "and nothing was recorded");
  await service.requestSession({ sessionId: "s-default" });
  assert.equal(created[0].mode, "virtual", "a request that names no kind still gets a private desktop");
});

test("an input-only session goes to Root1 as one, and is forgotten once it has ended itself", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const dir = await mkdtemp("/tmp/appmage-input-session-");
  const created = [];
  const sessions = new Map();
  const service = new RemoteSessionService({ getContextManager: () => null }, {
    uid: 959,
    allowSystemUser: true,
    fakeRoot: { async RemoteSessionCreate(raw) {
      const d = JSON.parse(raw);
      created.push(d);
      const descriptorPath = `${dir}/${d.sessionId}.json`;
      await writeFile(descriptorPath, raw);
      return JSON.stringify({ ok: true, state: "media-starting", descriptorPath });
    } },
    registry: {
      async initialize() {},
      get: (id) => sessions.get(id) || null,
      list: () => [...sessions.values()],
      async upsert(s) { sessions.set(s.sessionId, s); return s; },
      async patch(id, p) { const n = { ...sessions.get(id), ...p }; sessions.set(id, n); return n; },
      async remove(id) { sessions.delete(id); },
    },
    signalingBridge: { async sendToWorker() { return { ok: true }; } },
  });
  await service.initialize();
  assert.equal((await service.requestSession({ sessionId: "s-pad", mode: "input", username: "alice" })).mode, "input");
  await service.requestSession({ sessionId: "s-desk", mode: "shadow", username: "alice" });
  assert.deepEqual(created.map((d) => [d.mode, d.username]), [["input", "alice"], ["shadow", "alice"]]);
  await service.forgetEnded();
  assert.equal(service.listActive().length, 2);
  await rm(dir, { recursive: true });
  await service.forgetEnded();
  assert.deepEqual(service.listActive(), [], "ended by itself, or at the computer");
});
