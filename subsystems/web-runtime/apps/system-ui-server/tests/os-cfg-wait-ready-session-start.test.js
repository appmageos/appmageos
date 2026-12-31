// `os-cfg ui wait-ready login --uid <greeter>` right after a logout: the greeter's
// session socket does not exist yet. That used to fail at once (exit 1, "Transport
// socket not found" was not treated as a session still starting), and the abandoned
// call's timer later rejected unhandled, so the process also died with exit 1 after
// the surface had become ready. Runs the real os-cfg (Bun.connect) against a fake
// session socket that appears late.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const OS_CFG = new URL("../src/bin/os-cfg.js", import.meta.url).pathname;
const BUN = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
const UID = process.getuid();
const READY = { surface: "login", controllerInstanceId: "c-1", generation: 1, readinessPhase: "ready" };

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** A session socket that answers UiControllerRpc.surfaces with one ready login surface, but not the first IGNORE requests. */
function fakeSession(socketPath, { ignore = 0 } = {}) {
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const message = JSON.parse(buffer.subarray(4, 4 + length).toString());
        buffer = buffer.subarray(4 + length);
        if (message.type === "request" && ignore-- <= 0) socket.write(frame({ v: 1, type: "result", id: message.id, result: [READY] }));
      }
    });
  });
  return new Promise(resolve => server.listen(socketPath, () => resolve(server)));
}

function run(args, env) {
  return new Promise(resolve => {
    const child = spawn(BUN, [OS_CFG, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

test("wait-ready waits for a session socket that appears after a logout, then exits 0", { skip: !BUN && "bun not installed" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "os-cfg-wait-ready-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, String(UID)));
  let server;
  t.after(() => server?.close());
  const started = run(["ui", "wait-ready", "login", "--uid", String(UID), "--timeout", "8000"], { APPMAGE_SESSION_ROOT: root });
  await new Promise(done => setTimeout(done, 1500));
  server = await fakeSession(path.join(root, String(UID), "transport.sock"));
  const result = await started;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).controllerInstanceId, "c-1");
  assert.doesNotMatch(result.stderr, /Timed out after/);
});

test("wait-ready with no session reports not ready by its own timeout, with no stray timer error", { skip: !BUN && "bun not installed" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "os-cfg-wait-ready-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = await run(["ui", "wait-ready", "login", "--uid", String(UID), "--timeout", "1500"], { APPMAGE_SESSION_ROOT: root });
  assert.notEqual(result.code, 0);
  assert.match(result.stdout + result.stderr, /TARGET_NOT_READY: login; last phase=transport-unavailable/);
  assert.doesNotMatch(result.stderr, /Timed out after \d+ms waiting for UiControllerRpc\.surfaces/);
});

test("wait-ready asks again when a busy session server does not answer in time", { skip: !BUN && "bun not installed" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "os-cfg-wait-ready-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, String(UID)));
  const server = await fakeSession(path.join(root, String(UID), "transport.sock"), { ignore: 1 });
  t.after(() => server.close());
  const result = await run(["ui", "wait-ready", "login", "--uid", String(UID), "--timeout", "20000"], { APPMAGE_SESSION_ROOT: root });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).controllerInstanceId, "c-1");
});

test("a call without an answer in time says that the work may go on", { skip: !BUN && "bun not installed" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "os-cfg-wait-ready-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, String(UID)));
  const server = await fakeSession(path.join(root, String(UID), "transport.sock"), { ignore: 9 });
  t.after(() => server.close());
  const result = await run(["rpc", "call", "MachinesComponentRpc.stop", "{}", "--uid", String(UID), "--timeout", "300"], { APPMAGE_SESSION_ROOT: root });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Timed out after 300ms waiting for MachinesComponentRpc\.stop\. It may still be running/);
});
