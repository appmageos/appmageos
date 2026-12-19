import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Same computation ExperienceRuntimeService's own (module-private)
// editableProjectsRoot() uses -- duplicated here only because it isn't
// exported, same as this file's other tests build their own expectations
// rather than reach into service internals.
function editableProjectsRoot() {
  const home = process.env.HOME || os.homedir();
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "appmage", "experience", "projects");
}

test("Experience events are attributed only by their explicit session and generation", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const service = Object.create(ExperienceRuntimeService.prototype);
  service.sessions = new Map([["session-1", { id: "session-1", project: "/project", entrypoint: "main", runtimeGeneration: 3, status: "LOADING" }]]);
  const events = [];
  service._eventSubscribers = new Set([event => events.push(event)]);
  service._eventLogs = new Map();

  service._handleEvent({ event: "runtime.ready" });
  service._handleEvent({ sessionId: "other", event: "runtime.ready" });
  service._handleEvent({ sessionId: "session-1", entrypoint: "main", runtimeGeneration: 2, event: "runtime.ready" });
  assert.equal(events.length, 0);
  assert.equal(service.sessions.get("session-1").status, "LOADING");

  service._handleEvent({ sessionId: "session-1", entrypoint: "main", runtimeGeneration: 3, event: "runtime.ready", payload: { frame: 1 } });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { sessionId: "session-1", project: "/project", entrypoint: "main", runtimeGeneration: 3, event: "runtime.ready", payload: { frame: 1 }, at: events[0].at, seq: 1 });
  // Accepted events are also kept for agents polling getEvents.
  assert.equal(service._eventLogs.get("session-1").items.length, 1);
  assert.equal(service.sessions.get("session-1").status, "READY");
});

test("Experience creation passes identity into the isolated runtime", () => {
  const client = fs.readFileSync(path.join(appRoot, "src/client/core/ExperienceRuntimeBridge.js"), "utf8");
  const runtime = fs.readFileSync(path.resolve(appRoot, "../../experience-host/assets/experience-runtime.html"), "utf8");
  assert.match(client, /session=\$\{encodeURIComponent\(message\.sessionId\)\}/);
  assert.match(runtime, /sessionId, entrypoint: entrypointId, runtimeGeneration: 1/);
});

test("Experience sessions register in normal live-target discovery and track readiness", async () => {
  const fsPromises = await import("node:fs/promises");
  const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-live-target-test-"));
  await fsPromises.mkdir(path.join(tmp, "src", "entrypoints"), { recursive: true });
  await fsPromises.writeFile(path.join(tmp, "src", "entrypoints", "main.js"), "window.__appmageEntryPointClass = class {};");
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const updates = [];
  let removed = false;
  const ui = { registerExternalTarget: descriptor => ({ target: descriptor, update: change => { updates.push(change); return true; }, unregister: () => { removed = true; return true; } }) };
  const emitted = [];
  const appServer = { io: { emit: (...args) => emitted.push(args) }, getService: async name => {
    assert.equal(name, "UiControllerService");
    return ui;
  } };
  const service = new ExperienceRuntimeService(appServer);
  const session = await service.createSession({ project: tmp, entrypoint: "main", surfaceMode: "overlay" });
  assert.equal(service._surfaceHandles.get(session.id).target.surface, "experience_overlay");
  assert.equal(service._surfaceHandles.get(session.id).target.sessionId, session.id);
  service._handleEvent({ sessionId: session.id, entrypoint: "main", runtimeGeneration: 1, event: "runtime.ready" });
  assert.deepEqual(updates.at(-1), { readinessPhase: "ready" });
  await service.destroySession(session.id);
  assert.equal(removed, true);
  // runtime.ready is also pushed to live subscribers as experience:event-out.
  assert.deepEqual(emitted.map(item => item[0]), ["experience:create", "experience:event-out", "experience:destroy"]);
  await fsPromises.rm(tmp, { recursive: true, force: true });
});

// Regression coverage for the real bug found live 2026-09-15 (agent
// end-to-end validation pass): createSession against a real editable
// project (ensureDefaultProject's own output, an absolute path under
// editableProjectsRoot()) put the session straight into status ERROR --
// the runtime host had no URL to load its entrypoint scripts from. Fixed
// by computing `projectUrlBase` here and rewriting it client-side
// (ExperienceRuntimeBridge.js) into the URL a matching GatewayServer.js
// route (`/experience-project/`) actually serves.
test("createSession computes a URL-safe projectUrlBase for an editable project, but not for the template-relative shorthand", async () => {
  // createSession now validates the project/entrypoint actually exist on
  // disk before proceeding (Phase 5 item 4/5) -- build real throwaway
  // fixtures rather than the (real-deployed-OS-only) paths this test used
  // before that existed, and point the service at them via
  // `experienceAssetsRoot` / a temporarily-overridden XDG_DATA_HOME
  // (editableProjectsRoot() reads that env var fresh on every call, same
  // as computeProjectUrlBase's own internal use of it).
  const fsPromises = await import("node:fs/promises");
  const assetsRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-assets-"));
  const dataHome = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-data-"));
  const savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataHome;
  try {
    await fsPromises.mkdir(path.join(assetsRoot, "default-project", "src", "entrypoints"), { recursive: true });
    await fsPromises.writeFile(path.join(assetsRoot, "default-project", "src", "entrypoints", "atom.js"), "window.__appmageEntryPointClass = class {};");
    const editableRoot = path.join(editableProjectsRoot(), "default");
    await fsPromises.mkdir(path.join(editableRoot, "src", "entrypoints"), { recursive: true });
    await fsPromises.writeFile(path.join(editableRoot, "src", "entrypoints", "atom.js"), "window.__appmageEntryPointClass = class {};");

    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const ui = { registerExternalTarget: () => ({ target: {}, update: () => true, unregister: () => true }) };
    const emitted = [];
    const appServer = { io: { emit: (...args) => emitted.push(args) }, getService: async () => ui };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: assetsRoot });

    await service.createSession({ project: editableRoot, entrypoint: "atom", surfaceMode: "bounded" });
    const editableCreate = emitted.find((item) => item[0] === "experience:create")[1];
    assert.equal(editableCreate.projectUrlBase, "/experience-project/default");
    await service.destroySession(editableCreate.sessionId);

    emitted.length = 0;
    await service.createSession({ project: "default-project", entrypoint: "atom", surfaceMode: "bounded" });
    const shorthandCreate = emitted.find((item) => item[0] === "experience:create")[1];
    assert.equal(shorthandCreate.projectUrlBase, null);
  } finally {
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedXdg;
    await fsPromises.rm(assetsRoot, { recursive: true, force: true });
    await fsPromises.rm(dataHome, { recursive: true, force: true });
  }
});

test("client rewrites the URL project param to projectUrlBase when present, falls back to the raw project value otherwise", () => {
  const client = fs.readFileSync(path.join(appRoot, "src/client/core/ExperienceRuntimeBridge.js"), "utf8");
  assert.match(client, /const projectForUrl = message\.projectUrlBase \|\| message\.project;/);
});

test("GatewayServer serves an editable Experience project tree under /experience-project/", () => {
  const gateway = fs.readFileSync(path.resolve(appRoot, "../user-session-server/src/gateway/GatewayServer.js"), "utf8");
  // One asset server per session UID, rooted in that user's own data tree.
  assert.match(gateway, /this\.experienceProjectsAssetsByUid = new Map\(\)/);
  // The data tree comes from the per-user resolver (it moves into the home at the first 0.3
  // login), never a fixed /var path.
  assert.match(gateway, /const dataHome = await this\.userDataHomes\.dataHome\(uid\);\s*const root = path\.join\(dataHome, "appmage", "experience", "projects"\);/);
  assert.doesNotMatch(gateway, /\/var\/lib\/appmage\/users\/\$\{uid\}\/data\/appmage\/experience/);
  // Live-edited project files are never cached (no-store), unlike OS assets (no-cache + ETag).
  assert.match(gateway, /new AssetServer\(\{ root, cacheControl: NO_STORE, ownerUid: uid \}\)/);
  assert.match(gateway, /url\.pathname\.startsWith\("\/experience-project\/"\)/);
});

// Regression coverage for the real gap found live (Phase 5 item 5): a
// sendRequest sent while the runtime host is still booting (or after it
// already failed to boot) used to just sit for the full 8s REQUEST_TIMEOUT_MS
// with nothing listening on the other end, surfacing as a generic TIMEOUT
// that gave no signal the actual problem was session state, not a slow
// operation. Deterministic (no timing dependency) via direct session-map
// manipulation, matching this file's other tests' style.
test("sendRequest fails fast with SESSION_NOT_READY for a session that is still LOADING, without waiting for the request timeout", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const appServer = { io: { emit: () => {} } };
  const service = new ExperienceRuntimeService(appServer);
  service.sessions.set("session-1", { id: "session-1", project: "/project", entrypoint: "main", runtimeGeneration: 1, status: "LOADING" });

  const start = Date.now();
  await assert.rejects(
    service.sendRequest("session-1", "runtime.getStatus", {}, 5000),
    (err) => err.code === "SESSION_NOT_READY" && err.status === "LOADING",
  );
  assert.ok(Date.now() - start < 1000, "must fail immediately, not wait for the request timeout");
});

test("sendRequest fails fast with SESSION_NOT_READY for a session that failed to boot (status ERROR)", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const appServer = { io: { emit: () => {} } };
  const service = new ExperienceRuntimeService(appServer);
  service.sessions.set("session-1", { id: "session-1", project: "/project", entrypoint: "main", runtimeGeneration: 1, status: "ERROR" });

  await assert.rejects(
    service.sendRequest("session-1", "runtime.getStatus", {}, 5000),
    (err) => err.code === "SESSION_NOT_READY" && err.status === "ERROR",
  );
});

// Regression coverage for the createSession-time existence/compatibility
// checks (Phase 5 items 4/5/7): fail clearly BEFORE ever creating a native
// window/WebProcess for a project/entrypoint that doesn't exist, and for a
// project declaring an incompatible module ABI version -- rather than only
// discovering the problem later via the runtime host's own async
// boot-failure round trip.
test("createSession rejects a nonexistent project with PROJECT_NOT_FOUND before creating any session", async () => {
  const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
  const appServer = { io: { emit: () => {} }, getService: async () => ({ registerExternalTarget: () => ({}) }) };
  const service = new ExperienceRuntimeService(appServer);
  await assert.rejects(
    service.createSession({ project: "/definitely/does/not/exist", entrypoint: "main" }),
    (err) => err.code === "PROJECT_NOT_FOUND",
  );
  assert.equal(service.sessions.size, 0);
});

test("createSession rejects a nonexistent entrypoint with ENTRYPOINT_NOT_FOUND before creating any session", async () => {
  const fsPromises = await import("node:fs/promises");
  const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-entrypoint-test-"));
  await fsPromises.mkdir(path.join(tmp, "src", "entrypoints"), { recursive: true });
  await fsPromises.writeFile(path.join(tmp, "src", "entrypoints", "main.js"), "window.__appmageEntryPointClass = class {};");
  try {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const appServer = { io: { emit: () => {} }, getService: async () => ({ registerExternalTarget: () => ({}) }) };
    const service = new ExperienceRuntimeService(appServer);
    await assert.rejects(
      service.createSession({ project: tmp, entrypoint: "this-entrypoint-does-not-exist" }),
      (err) => err.code === "ENTRYPOINT_NOT_FOUND",
    );
    assert.equal(service.sessions.size, 0);
  } finally {
    await fsPromises.rm(tmp, { recursive: true, force: true });
  }
});

test("createSession rejects a project declaring an incompatible module ABI version with INCOMPATIBLE_PROJECT", async () => {
  const fsPromises = await import("node:fs/promises");
  const tmp = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-abi-test-"));
  await fsPromises.mkdir(path.join(tmp, "src", "entrypoints"), { recursive: true });
  await fsPromises.writeFile(path.join(tmp, "src", "entrypoints", "main.js"), "window.__appmageEntryPointClass = class {};");
  await fsPromises.writeFile(path.join(tmp, "experience.yaml"), "sdk:\n  moduleAbiVersion: \"99.0\"\n");
  try {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const appServer = { io: { emit: () => {} }, getService: async () => ({ registerExternalTarget: () => ({}) }) };
    const service = new ExperienceRuntimeService(appServer);
    await assert.rejects(
      service.createSession({ project: tmp, entrypoint: "main" }),
      (err) => err.code === "INCOMPATIBLE_PROJECT",
    );
    assert.equal(service.sessions.size, 0);
  } finally {
    await fsPromises.rm(tmp, { recursive: true, force: true });
  }
});

test("getCapabilities exposes SDK/module-ABI version, the reusable library, and asset providers without a session", async () => {
  const fsPromises = await import("node:fs/promises");
  const assetsRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "appmage-experience-caps-test-"));
  await fsPromises.mkdir(path.join(assetsRoot, "library"), { recursive: true });
  await fsPromises.mkdir(path.join(assetsRoot, "default-project"), { recursive: true });
  await fsPromises.writeFile(
    path.join(assetsRoot, "library", "manifest.js"),
    'window.AppMageLibraryManifest = { systems: [{ id: "library/systems/path-motion", purpose: "test" }], controllers: [], prefabs: [] };',
  );
  await fsPromises.writeFile(path.join(assetsRoot, "default-project", "experience.yaml"), "template:\n  version: 9.9.9\n");
  try {
    const { default: ExperienceRuntimeService } = await import("../src/server/services/ExperienceRuntimeService.js");
    const appServer = { io: { emit: () => {} } };
    const service = new ExperienceRuntimeService(appServer, { experienceAssetsRoot: assetsRoot });
    const caps = await service.getCapabilities();
    assert.equal(typeof caps.sdkVersion, "string");
    assert.equal(typeof caps.moduleAbiVersion, "string");
    assert.equal(caps.templateVersion, "9.9.9");
    assert.ok(Array.isArray(caps.library.systems) && caps.library.systems.length > 0);
    assert.ok(caps.library.systems.some((s) => s.id === "library/systems/path-motion"));
    assert.deepEqual(caps.surface.supportedModes, ["overlay", "bounded", "window", "presentation", "fullscreen"]);
    assert.equal(service.sessions.size, 0);
  } finally {
    await fsPromises.rm(assetsRoot, { recursive: true, force: true });
  }
});
