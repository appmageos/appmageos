// "Report lost" (machine-groups-and-sync.md §22.2): when the portal answers a check-in with the
// "machine-lost" verdict, the machine agent asks Root1 (appmage-rootctl machine-lost-lock, polkit
// org.appmage.machine-lost.lock: only the appmage-agent user without a prompt) to lock every
// session and, on an encrypted computer, wipe automatic unlock and power off
// (disk-encryption-and-home-storage.md §5.6). Root1's answer is checked: ok, sessions "locked" and
// tpm "wiped" or "not-encrypted"; malformed or partial answers are failures and retried at the
// next verdict (heartbeats every 10 s). A plain "unknown computer" refusal locks nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import AgentConnectionService, { MACHINE_LOST_CODE, lostLockComplete } from "../src/server/services/AgentConnectionService.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };

const LOCKED = { ok: true, sessions: "locked", tpm: "wiped", poweroff: "scheduled" };

function agent(calls, { fail = false, answers = null } = {}) {
  const svc = Object.create(AgentConnectionService.prototype);
  svc.log = quiet;
  svc.statusPath = null;
  svc._link = { state: "down", reason: null, lastAckAt: 0 };
  svc._runRootctl = async (args) => {
    calls.push(args);
    if (fail) throw new Error("not authorized");
    return answers ? answers.shift() : LOCKED;
  };
  return svc;
}

test("a machine-lost verdict locks every session and the drive through Root1", async () => {
  const calls = [];
  const svc = agent(calls);
  await svc._handleFrame({ type: "heartbeat-nack", machineId: "m1", reason: "This computer was reported lost", code: MACHINE_LOST_CODE });
  assert.deepEqual(calls, [["machine-lost-lock"]]);
  const link = await svc.getLinkStatus();
  assert.equal(link.state, "lost");
  assert.match(link.reason, /reported lost/);
});

test("a plain refusal (unknown computer) locks nothing", async () => {
  const calls = [];
  const svc = agent(calls);
  await svc._handleFrame({ type: "heartbeat-nack", machineId: "m1", reason: "This portal does not know this computer" });
  assert.deepEqual(calls, []);
  assert.equal((await svc.getLinkStatus()).state, "rejected");
});

const frame = { type: "heartbeat-nack", machineId: "m1", code: MACHINE_LOST_CODE };

test("after a full lock, repeated verdicts lock again at most once a minute", async () => {
  const calls = [];
  const svc = agent(calls);
  await svc._handleFrame(frame);
  await svc._handleFrame(frame);
  assert.equal(calls.length, 1);
  svc._lostLock.at = Date.now() - 61_000;
  await svc._handleFrame(frame);
  assert.equal(calls.length, 2);
});

test("a thrown, partial or malformed Root1 answer is a failure retried at the next verdict", async () => {
  for (const answers of [
    [{ ok: false, sessions: "locked", tpm: "failed", poweroff: "skipped" }, LOCKED],
    [{ ok: true, sessions: "locked" }, LOCKED],
    [{ ok: true, sessions: "locked", homes: "locked" }, LOCKED],
    [{ ok: true, sessions: "failed", tpm: "wiped" }, LOCKED],
    [{ ok: true }, LOCKED],
    [null, LOCKED],
    ["locked", LOCKED],
  ]) {
    const calls = [];
    const svc = agent(calls, { answers: [...answers] });
    await svc._handleFrame(frame);
    assert.equal(svc._lostLock.done, false, JSON.stringify(answers[0]));
    svc._lostLock.at = Date.now() - 11_000;
    await svc._handleFrame(frame);
    assert.equal(calls.length, 2, "retried after the short retry delay, not a minute");
    assert.equal(svc._lostLock.done, true);
  }
  const calls = [];
  const svc = agent(calls, { fail: true });
  await svc._handleFrame(frame);
  assert.equal(svc._lostLock.done, false);
  assert.equal(calls.length, 1, "a failure is logged, not thrown");
});

test("rootctl output that is not JSON is malformed, never success", async () => {
  const src = await readFile(new URL("../src/server/services/AgentConnectionService.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async _runRootctl("), src.indexOf("_deviceChannels()"));
  assert.doesNotMatch(body, /ok: true/);
});

test("the rootctl call is a fixed argv with no input from the portal", async () => {
  const src = await readFile(new URL("../src/server/services/AgentConnectionService.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async _lockLostMachine("), src.indexOf("async _runRootctl("));
  assert.match(body, /_runRootctl\(\["machine-lost-lock"\]\)/);
  assert.doesNotMatch(body, /frame\./, "nothing from the frame reaches the command");
});

test("the §5.6 answer: an unencrypted computer is done once its sessions are locked", () => {
  assert.equal(lostLockComplete({ ok: true, sessions: "locked", tpm: "not-encrypted", poweroff: "skipped" }), true);
  assert.equal(lostLockComplete({ ok: true, sessions: "locked", tpm: "wiped", poweroff: "skipped" }), true, "a second report powers off only once");
  assert.equal(lostLockComplete({ ok: true, sessions: "locked", homes: "locked" }), false, "the old homes step is not the answer any more");
});
