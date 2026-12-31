import nodeTest from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PtySessionService from "../src/server/services/PtySessionService.js";

// Closing a tab reports the session scope, the helper-observed shell scope and unverified descendants separately.
// These tests run the REAL helper binary and real shells; the binary comes from `just pty-helper build`.
const HELPER = fileURLToPath(new URL("../../../pty-helper/target/release/appmage-pty-helper", import.meta.url));
// The helper is built in the builder container. A plain test run (scripts/test-all.sh) names these tests as skipped;
// with APPMAGE_REQUIRE_PTY_HELPER=1 a missing helper is an error.
if (!fs.existsSync(HELPER) && process.env.APPMAGE_REQUIRE_PTY_HELPER) throw new Error(`PTY helper binary missing at ${HELPER}: run \`just pty-helper build\` first`);
const test = fs.existsSync(HELPER) ? nodeTest : nodeTest.skip;

function harness(home, overrides = {}) {
  const service = Object.create(PtySessionService.prototype);
  Object.assign(service, {
    sessions: new Map(), restoreLayout: new Map(), streamTokens: new Map(), disconnectTimers: new Map(),
    appServer: { io: { sockets: { sockets: new Map() } } },
    log: { info() {}, warn() {}, error() {} },
    identity: { resolveUserByName: username => ({ username, uid: process.getuid(), gid: process.getgid(), home }) },
    assertUser() {},
    getSettings: async () => ({ closeBehavior: "keep-until-logout" }),
    profileFor: async () => ({ shell: "/bin/sh" }),
    resolveShell: async () => "/bin/sh",
    resolveCwd: async () => home,
    buildEnvironment: () => ({}),
    attachSocket: () => ({ streamToken: "token" }),
    ownerKey: user => `unix:${user.uid}`,
    ptyHelperPath: HELPER,
    pendingRestore: null,
    ...overrides
  });
  return service;
}
const user = home => ({ username: "alice", uid: process.getuid(), gid: process.getgid(), home });
const running = marker => spawnSync("pgrep", ["-f", `^sleep ${marker}$`]).stdout.length > 0;
const reap = marker => spawnSync("pkill", ["-KILL", "-f", `^sleep ${marker}$`]);
const until = async (check, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise(r => setTimeout(r, 25)); } return check(); };

async function withService(run, overrides) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-close-"));
  const service = harness(home, overrides);
  try { await run(service, user(home)); } finally {
    for (const session of [...service.sessions.values()]) { try { service.killSession(session); } catch { /* best effort */ } }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("closing a tab with a default foreground job confirms the shell exit and the job ends with the hangup", async () => withService(async (service, alice) => {
  const created = await service.createSession(alice, "s", { title: "fg" });
  const session = service.sessions.get(created.id);
  await new Promise(r => setTimeout(r, 400));
  session.process.write("sleep 6771\n");
  assert.equal(await until(() => running("6771")), true);
  const result = await service.closeSession(alice, created.id);
  assert.equal(result.success, true); assert.equal(result.shell.state, "exited"); assert.equal(result.descendants, "not-verified");
  assert.equal(Number.isInteger(result.shell.exitCode), true);
  assert.ok(!service.listSessions(alice).map(item => item.id).includes(created.id));
  assert.equal(await until(() => !running("6771")), true);
  reap("6771");
}));

test("a hangup-ignoring job survives its closed tab and is not reported as a failure; descendants stay unverified", async () => withService(async (service, alice) => {
  const created = await service.createSession(alice, "s", { title: "nohup" });
  const session = service.sessions.get(created.id);
  await new Promise(r => setTimeout(r, 400));
  session.process.write("(trap '' HUP; exec sleep 6772)\n");
  assert.equal(await until(() => running("6772")), true);
  const result = await service.closeSession(alice, created.id);
  assert.equal(result.success, true); assert.equal(result.shell.state, "exited"); assert.equal(result.descendants, "not-verified");
  await new Promise(r => setTimeout(r, 400));
  assert.equal(running("6772"), true);      // nohup semantics preserved: no TERM, KILL or group escalation
  reap("6772");
}));

test("a shell that ignores hangup is reported still-running within the bound, not forced, and the tab is still closed", async () => withService(async (service, alice) => {
  const created = await service.createSession(alice, "s", { title: "stubborn" });
  const session = service.sessions.get(created.id);
  await new Promise(r => setTimeout(r, 400));
  session.process.write("trap '' HUP; sleep 6773\n");
  assert.equal(await until(() => running("6773")), true);
  const started = Date.now();
  const result = await service.closeSession(alice, created.id);
  assert.equal(result.shell.state, "still-running");
  assert.equal(result.descendants, "not-verified");
  assert.ok(Date.now() - started < 3500);
  assert.ok(!service.listSessions(alice).map(item => item.id).includes(created.id));
  assert.equal(running("6773"), true);
  reap("6773");
}));

test("a helper that never answers, and a helper without close support, are unknown, never exited", async () => {
  const wedged = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-wedged-"));
  const script = path.join(wedged, "helper.sh");
  fs.writeFileSync(script, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
  try {
    await withService(async (service, alice) => {
      const created = await service.createSession(alice, "s", { title: "wedged" });
  const session = service.sessions.get(created.id);
      const started = Date.now();
      const result = await service.closeSession(alice, created.id);
      assert.equal(result.shell.state, "unknown");
      assert.ok(Date.now() - started < 2500);
      assert.ok(!service.listSessions(alice).map(item => item.id).includes(created.id));
    }, { ptyHelperPath: script, closeWaitMs: 300 });
    await withService(async (service, alice) => {
      const created = await service.createSession(alice, "s", { title: "old-helper" });
  const session = service.sessions.get(created.id);
      const result = await service.closeSession(alice, created.id);
      assert.equal(result.success, true); assert.equal(result.shell.state, "unknown"); assert.equal(result.descendants, "not-verified");
    }, { spawnPtyHelper: () => ({ pid: 1, onData() {}, onExit() {}, write() {}, kill() {} }) });
  } finally { fs.rmSync(wedged, { recursive: true, force: true }); }
});

test("a helper's explicit unknown report (wait failed, no owned shell handle) is returned as unknown with its reason, immediately", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-unknown-"));
  const script = path.join(dir, "helper.sh");
  fs.writeFileSync(script, "#!/bin/sh\nread line\necho '{\"type\":\"closed\",\"shell\":\"unknown\",\"reason\":\"wait-failed\",\"waitedMs\":3}'\nsleep 1\n", { mode: 0o755 });
  try {
    await withService(async (service, alice) => {
      const created = await service.createSession(alice, "s", { title: "unknown-report" });
      const started = Date.now();
      const result = await service.closeSession(alice, created.id);
      assert.equal(result.shell.state, "unknown");
      assert.equal(result.shell.reason, "wait-failed");
      assert.ok(Date.now() - started < 1500, "answered by the report, not by the outer timeout");
      assert.ok(!service.listSessions(alice).map(item => item.id).includes(created.id));
    }, { ptyHelperPath: script, closeWaitMs: 5000 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("helper death is not a shell exit: a crashed helper or a malformed exit frame closes as unknown and never promotes a status", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-crash-"));
  const stubs = {
    crash: "#!/bin/sh\nexit 0\n",                                                    // exits with status 0 and no frame at all
    malformed: "#!/bin/sh\necho '{\"type\":\"exit\"}'\nexit 0\n",                         // exit frame without an exit code
    stringCode: "#!/bin/sh\necho '{\"type\":\"exit\",\"exitCode\":\"0\"}'\nexit 0\n",   // wrong type must not become success
    outOfRange: "#!/bin/sh\necho '{\"type\":\"exit\",\"exitCode\":4096}'\nexit 0\n"
  };
  try {
    for (const [label, body] of Object.entries(stubs)) {
      const script = path.join(dir, `${label}.sh`);
      fs.writeFileSync(script, body, { mode: 0o755 });
      await withService(async (service, alice) => {
        const created = await service.createSession(alice, "s", { title: label });
        const session = service.sessions.get(created.id);
        assert.equal(await until(() => session.exited === true), true, `${label}: the helper ended`);
        assert.equal(session.shellExitConfirmed, false, `${label}: not promoted to a shell exit`);
        assert.equal(session.exitCode, null, `${label}: no exit code invented`);
        const listed = service.listSessions(alice).find(item => item.id === created.id);
        assert.equal(listed.shellExitConfirmed, false);
        assert.equal(listed.exitCode, null);
        const result = await service.closeSession(alice, created.id);
        assert.equal(result.success, true);
        assert.equal(result.shell.state, "unknown", `${label}: helper death is not shell exit`);
        assert.equal(result.shell.reason, "helper-ended-without-shell-exit");
      }, { ptyHelperPath: script });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("closing an already exited session reports its recorded exit and a repeated close is the same single close", async () => withService(async (service, alice) => {
  const created = await service.createSession(alice, "s", { title: "exited" });
  const session = service.sessions.get(created.id);
  await new Promise(r => setTimeout(r, 400));
  session.process.write("exit 7\n");
  assert.equal(await until(() => session.exited === true), true);
  const [first, second] = await Promise.all([service.closeSession(alice, created.id), service.closeSession(alice, created.id).catch(error => ({ error: error.message }))]);
  assert.equal(first.success, true); assert.equal(first.shell.state, "exited"); assert.equal(first.shell.exitCode, 7); assert.equal(first.descendants, "not-verified");
  assert.ok(second.shell?.state ?? second.error);
}));

test("shutting the service down keeps the saved restore descriptors: ending PTYs at shutdown must not rewrite the file smaller", async () => withService(async (service, alice) => {
  const a = await service.createSession(alice, "s", { title: "keep-a" });
  const b = await service.createSession(alice, "s", { title: "keep-b" });
  await service.saveRestoreOrder(alice, { sessionIds: [b.id, a.id], activeSessionId: a.id });
  const file = path.join(alice.home, ".local/state/appmage/apps/org.appmage.Terminal/profiles/default/session.json");
  const before = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(before.sessions.map(item => item.restoreKey), [b.restoreKey, a.restoreKey]);
  await service.destroy();
  // the helpers' exit frames and close events arrive after destroy(): they must not persist an emptied session list
  await new Promise(resolve => setTimeout(resolve, 1200));
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(after.sessions.map(item => item.restoreKey), [b.restoreKey, a.restoreKey], "descriptors and order survived the shutdown");
  assert.equal(after.activeRestoreKey, a.restoreKey, "and the selected tab");
}));

test("a persist already queued or running when shutdown starts cannot serialize the emptied session list", async () => withService(async (service, alice) => {
  const a = await service.createSession(alice, "s", { title: "q-a" });
  const b = await service.createSession(alice, "s", { title: "q-b" });
  await service.saveRestoreOrder(alice, { sessionIds: [a.id, b.id], activeSessionId: b.id });
  const file = path.join(alice.home, ".local/state/appmage/apps/org.appmage.Terminal/profiles/default/session.json");
  const keys = () => JSON.parse(fs.readFileSync(file, "utf8")).sessions.map(item => item.restoreKey);
  assert.deepEqual(keys(), [a.restoreKey, b.restoreKey]);
  // 1. a slow in-flight write: destroy drains it while the sessions are still live, and it writes the live list
  const realWrite = service.writeState.bind(service);
  let slowed = 0;
  service.writeState = async (...args) => { slowed += 1; await new Promise(resolve => setTimeout(resolve, 300)); return realWrite(...args); };
  const queued = service.persistState(alice);
  await service.destroy();
  await queued;
  assert.ok(slowed >= 1, "the queued write really ran through the slow path");
  assert.deepEqual(keys(), [a.restoreKey, b.restoreKey], "the drained write saved the live list, not an emptied one");
  // 2. anything requested after shutdown began is a no-op at the final guard, even when it was queued behind other work
  service.writeState = realWrite;
  await service.persistState(alice);
  await service.writeState(alice, [], null);
  assert.deepEqual(keys(), [a.restoreKey, b.restoreKey], "late persists and direct writes do not shrink the file");
}));
