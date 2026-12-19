// "The experience" without its id: one runs at a time, so sendRequest and destroySession without a sessionId act
// on the running one; with none (or several) they say so instead of guessing (SHOWCASE-create, 2026-12-09: a shot
// list could open an experience with an rpc step but had no way to drive or close it, not knowing the new id).
import test from "node:test";
import assert from "node:assert/strict";
import ExperienceRuntimeService from "../src/server/services/ExperienceRuntimeService.js";

function service(sessions) {
  const svc = Object.create(ExperienceRuntimeService.prototype);
  svc.sessions = new Map(sessions.map((s) => [s.id, { ...s }]));
  svc._eventLogs = new Map();
  svc._surfaceHandles = new Map();
  svc.appServer = { io: { emit() {} } };
  return svc;
}

test("destroySession without an id closes the running experience", async () => {
  const svc = service([{ id: "a", status: "READY" }]);
  assert.deepEqual(await svc.destroySession(), { ok: true });
  assert.equal(svc.sessions.size, 0);
  assert.deepEqual(await svc.destroySession(), { ok: false, reason: "not_found" }, "nothing left to close");
});

test("sendRequest without an id goes to the running experience; none running is SESSION_NOT_FOUND", async () => {
  const svc = service([{ id: "a", status: "LOADING" }]);
  await assert.rejects(svc.sendRequest(undefined, "runtime.getStatus"), (e) => e.code === "SESSION_NOT_READY", "resolved to session a (still loading)");
  const none = service([]);
  await assert.rejects(none.sendRequest(undefined, "runtime.getStatus"), (e) => e.code === "SESSION_NOT_FOUND" && /No experience is running/.test(e.message));
  const two = service([{ id: "a", status: "READY" }, { id: "b", status: "READY" }]);
  await assert.rejects(two.sendRequest(undefined, "runtime.getStatus"), (e) => e.code === "SESSION_NOT_FOUND");
  assert.deepEqual(await two.destroySession(), { ok: false, reason: "not_found" }, "never guesses between two");
});

test("sendRequest declares its risk (local-write) so the Auto reviewer does not class a live reload as outward", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/server/rpc/ExperienceRuntimeRpc.js", import.meta.url), "utf8");
  const decorator = src.slice(src.lastIndexOf("@rpcMethod(", src.indexOf("  sendRequest(")), src.indexOf("  sendRequest("));
  assert.match(decorator, /risk: "local-write"/);
});
