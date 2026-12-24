import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import RemoteSignService, { loginSignOf } from "../src/server/services/RemoteSignService.js";
import { mayReceive } from "../../user-session-server/src/shared/audience.js";
import { loginMethods } from "../../../../../scripts/check-shell-bridge.mjs";

const LOGIN_PAGE = { osUser: { roles: ["os:greeter"] } };

async function sign(root) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remote-sign-"));
  const sent = [];
  const appServer = { io: { emit: (name, data) => sent.push([name, name === "remote-sign-changed" ? data.sessions.map((s) => `${s.sessionId}:${s.viewer}`) : data]) } };
  return { dir, sent, service: new RemoteSignService(appServer, { pollMs: 0, sessionsDir: dir, rootClient: root }) };
}

test("Root1 is asked only while a session exists, and a change is told once", async () => {
  let asked = 0;
  let viewer = "yes";
  const { dir, sent, service } = await sign({ here: async () => { asked++; return { ok: true, sessions: [{ sessionId: "a", viewer }] }; } });
  await service.refresh();
  assert.equal(asked, 0);
  await mkdir(path.join(dir, "a"));
  await service.refresh();
  await service.refresh();
  viewer = "no";
  await service.refresh();
  await rm(path.join(dir, "a"), { recursive: true });
  await service.refresh();
  assert.deepEqual(sent.filter(([name]) => name === "remote-sign-changed"), [["remote-sign-changed", ["a:yes"]], ["remote-sign-changed", ["a:no"]], ["remote-sign-changed", []]]);
  assert.equal(asked, 3);
  await rm(dir, { recursive: true });
});

test("when Root1 cannot say, the sign stays", async () => {
  let fails = false;
  const { dir, sent, service } = await sign({ here: async () => { if (fails) throw new Error("bus"); return { sessions: [{ sessionId: "a", viewer: "yes" }] }; } });
  await mkdir(path.join(dir, "a"));
  await service.refresh();
  fails = true;
  assert.equal((await service.refresh()).length, 1);
  assert.equal(sent.filter(([name]) => name === "remote-sign-changed").length, 1);
  await rm(dir, { recursive: true });
});

test("only a missing folder means that no session is open; any other failure asks Root1", async () => {
  const { dir, service } = await sign({ here: async () => ({ sessions: [{ sessionId: "a", viewer: "yes" }] }) });
  service.dir = path.join(dir, "none");
  assert.equal((await service.refresh()).length, 0);
  service.dir = path.join(dir, "x".repeat(300));
  assert.equal((await service.refresh()).length, 1);
  await rm(dir, { recursive: true });
});

test("ends only a session on this desktop, and a refusal is not hidden", async () => {
  const closed = [];
  const { dir, service } = await sign({
    here: async () => ({ sessions: closed.includes("a") ? [] : [{ sessionId: "a", viewer: "no" }] }),
    close: async (id) => { if (id === "a" && !closed.length) { closed.push(id); return { ok: true }; } throw new Error("refused"); },
  });
  await mkdir(path.join(dir, "a"));
  assert.deepEqual(await service.end("someone-elses"), { ok: true, ended: false });
  assert.deepEqual(await service.end("a"), { ok: true, ended: true });
  assert.deepEqual(service.sessions, []);
  const refusing = await sign({ here: async () => ({ sessions: [{ sessionId: "b", viewer: "no" }] }), close: async () => { throw new Error("refused"); } });
  await mkdir(path.join(refusing.dir, "b"));
  await assert.rejects(refusing.service.end("b"), /refused/);
  await rm(dir, { recursive: true }); await rm(refusing.dir, { recursive: true });
});

test("before anybody has signed in only two values go out: that a session shows the login screen, and its kind", async () => {
  const secret = { sessionId: "secret-id", link: "connected", viewer: "yes", createdAt: "2026-12-23T00:00:00Z", username: "secret-name", address: "192.0.2.7", future: "secret-more" };
  let sessions = [{ ...secret, mode: "shadow" }];
  let fails = false;
  const { dir, sent, service } = await sign({ here: async () => { if (fails) throw new Error("bus"); return { sessions }; } });
  assert.deepEqual(await service.loginSign(), { showing: false, kind: null });
  await mkdir(path.join(dir, "a"));
  // deepEqual: one more field fails here, and needs a new decision (LOGIN_METHODS in scripts/check-shell-bridge.mjs).
  assert.deepEqual(await service.loginSign(), { showing: true, kind: "control" });
  const events = sent.filter(([name]) => mayReceive(LOGIN_PAGE, name));
  assert.deepEqual(events, [["remote-login-sign-changed", { showing: true, kind: "control" }]]);
  fails = true;
  await assert.rejects(service.loginSign(), (error) => /not known/.test(error.message) && !/secret|bus/.test(error.message));
  fails = false;
  sessions = [{ ...secret, mode: "input" }, { ...secret, mode: "virtual" }];
  assert.deepEqual(await service.loginSign(), { showing: false, kind: null }, "these do not show the login screen");
  assert.deepEqual(loginSignOf([{ mode: "a later kind" }]), { showing: true, kind: "control" }, "in doubt it is shown");
  assert.deepEqual(loginSignOf([{ mode: "view" }]), { showing: true, kind: "view" });
  assert.deepEqual(loginSignOf([{ mode: "view" }, { mode: "shadow" }]), { showing: true, kind: "control" });
  await rm(dir, { recursive: true });
});

test("the login screen may call that read and no other of the sign", async () => {
  const open = loginMethods(await readFile(new URL("../src/server/rpc/RemoteSignRpc.js", import.meta.url), "utf8"));
  assert.deepEqual(open, ["RemoteSignRpc.getLoginSign"]);
  assert.equal(mayReceive(LOGIN_PAGE, "remote-sign-changed"), false);
});
