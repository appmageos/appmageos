// The heartbeat reports each local login's linked AppMage identity (ids only) and the OS version,
// which MageLink uses for access-profile logins and the computer page. Minimal payload: nothing
// else about the person.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import { recordLinkedLogin, forgetLinkedLogin } from "../src/server/helpers/linked-login.js";

const uid = process.getuid();

async function heartbeat(dir, osRelease) {
  const sent = [];
  const svc = Object.create(AgentConnectionService.prototype);
  Object.assign(svc, { machineId: "m1", _connected: true, ws: { readyState: 1, send: (s) => sent.push(JSON.parse(s)) },
    linkedLoginsDir: dir, osReleasePath: osRelease, userNameOf: async (u) => (u === uid ? "alice" : null), log: { warn() {}, debug() {} } });
  svc._collectMetrics = async () => ({});
  svc._supernetStatus = async () => ({});
  svc._getActivePhysicalUser = async () => null;
  svc.appServer = { getService: async () => null };
  await svc._sendHeartbeat();
  return sent[0];
}

test("linkedLogins: each login's own record, owner-checked; osVersion from os-release", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linked-"));
  try {
    const rel = path.join(dir, "os-release");
    await writeFile(rel, 'NAME="AppMageOS"\nIMAGE_VERSION=0.3.0-dev.42\nVERSION_ID=0.3\n');
    await recordLinkedLogin("user_abc123", { dir, uid });
    // Another uid's name but owned by us: a login can't speak for another.
    await writeFile(path.join(dir, `${uid + 1}.json`), JSON.stringify({ portalUserId: "spoofed" }));
    await symlink(path.join(dir, `${uid}.json`), path.join(dir, "12345.json"));
    await writeFile(path.join(dir, "notes.txt"), "x");
    const hb = await heartbeat(dir, rel);
    assert.deepEqual(hb.linkedLogins, [{ localUser: "alice", portalUserId: "user_abc123" }]);
    assert.equal(hb.osVersion, "0.3.0-dev.42");
    await forgetLinkedLogin({ dir, uid });
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, `${uid}.json`), "utf8")), {}, "the name stays taken");
    assert.deepEqual((await heartbeat(dir, rel)).linkedLogins, []);
    const bad = await heartbeat(path.join(dir, "missing"), path.join(dir, "missing-release"));
    assert.deepEqual(bad.linkedLogins, []);
    assert.equal(bad.osVersion, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an invalid portal user id is never recorded or reported", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linked-"));
  try {
    await assert.rejects(recordLinkedLogin("not valid / id", { dir, uid }));
    await writeFile(path.join(dir, `${uid}.json`), JSON.stringify({ portalUserId: "x".repeat(200) }));
    assert.deepEqual((await heartbeat(dir, "/nonexistent")).linkedLogins, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sessionModes: input only when the installed streaming worker says that it can", async () => {
  const { chmod } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(os.tmpdir(), "modes-"));
  try {
    const worker = path.join(dir, "worker");
    const svc = Object.create(AgentConnectionService.prototype);
    Object.assign(svc, { streamWorkerPath: worker, streamLauncherPath: worker });
    const install = async (script) => { await rm(worker, { force: true }); await writeFile(worker, `#!/bin/sh\necho run >> ${dir}/runs\n${script}\n`); await chmod(worker, 0o755); };
    const basic = ["shadow", "virtual", "vm"];
    assert.deepEqual(await svc._sessionModes(), basic, "no worker");
    await install(`echo '["shadow","virtual","vm","input"]'`);
    assert.deepEqual(await svc._sessionModes(), [...basic, "input"]);
    await svc._sessionModes();
    assert.equal((await readFile(path.join(dir, "runs"), "utf8")).trim().split("\n").length, 1, "asked once per installed worker");
    await install("echo 'error: unexpected argument' >&2; exit 2");
    assert.deepEqual(await svc._sessionModes(), basic, "after a rollback");
    await install("echo not-json; exit 0");
    assert.deepEqual(await svc._sessionModes(), basic);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
