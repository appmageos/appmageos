// Security review 2026-12-17 (HIGH 1): the installed system's first join goes through the session
// agent's dedicated verb (remote-agent-enroll-install), which Root1 accepts only with the
// installer's one-time approval; an ordinary join keeps the administrator window
// (remote-agent-enroll). A join Root1 does not take leaves nothing behind here (no agent token in
// the state dir) and is given back to the portal at once as the machine itself
// (POST /public/machine/leave with the enrolment's own token), so no ghost computer, seat or mesh
// key stays in the account. Tokens below are synthetic.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import OSSupernet from "../src/server/services/OSSupernet.js";

const dirs = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const ENROLLMENT = { machineId: "m-new", subscriptionId: "s1", agentToken: "SYNTHETIC-agent-token", agentManagerUrl: "https://portal.test/agent" };
const exists = (p) => stat(p).then(() => true, () => false);

async function supernet({ refuse = false, leave = 200 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "join-release-")); dirs.push(dir);
  process.env.APPMAGE_STATE_DIR = dir;
  const runs = [], posts = [];
  const s = Object.create(OSSupernet.prototype);
  s.enrolled = false;
  s.log = { info() {}, warn() {}, error() {} };
  s.paths = { agentConfig: `${dir}/agent-config.json`, agentToken: `${dir}/agent-token`, machineAccount: `${dir}/machine-account.json`, portalLeavePending: `${dir}/portal-leave-pending.json`, portalReleasePending: `${dir}/portal-release-pending.json` };
  s.appServer = { getService: async (name) => (name === "Root1ClientService" ? { async run(args) { runs.push(args[0]); if (refuse) throw new Error("Privileged operation failed: not approved"); return { ok: true }; } } : null) };
  s.rememberAccount = async () => {};
  s.getPortalUrl = async () => "https://portal.test";
  s.fetch = async (url, init) => { posts.push({ url, auth: init.headers.Authorization }); return { ok: leave < 300, status: leave, json: async () => ({ ok: leave < 300 }) }; };
  return { s, runs, posts, dir };
}

test("the first join uses the install verb; an ordinary join keeps the administrator's", async () => {
  const a = await supernet();
  await a.s.attachWithEnrollment(ENROLLMENT, "https://portal.test", { viaInstall: true });
  assert.deepEqual(a.runs, ["remote-agent-enroll-install"]);
  const b = await supernet();
  await b.s.attachWithEnrollment(ENROLLMENT, "https://portal.test");
  assert.deepEqual(b.runs, ["remote-agent-enroll"]);
});

test("Root1 refuses: no agent token or enrolment is left in the state dir, and nothing claims joined", async () => {
  const { s, dir } = await supernet({ refuse: true });
  await assert.rejects(s.attachWithEnrollment(ENROLLMENT, "https://portal.test", { viaInstall: true }));
  assert.equal(s.enrolled, false);
  assert.equal(await exists(`${dir}/agent-token`), false);
  assert.equal(await exists(`${dir}/agent-config.json`), false);
});

test("an enrolment not applied here is given back to the portal as the machine itself", async () => {
  const { s, posts, dir } = await supernet();
  assert.deepEqual(await s.releaseUnappliedEnrollment(ENROLLMENT, "https://portal.test/"), { ok: true, released: true });
  assert.deepEqual(posts, [{ url: "https://portal.test/public/machine/leave", auth: "Bearer SYNTHETIC-agent-token" }]);
  assert.equal(await exists(`${dir}/portal-leave-pending.json`), false);
});

test("the portal unreachable: the release is kept (0600, a list beside any pending leave) and tried again later", async () => {
  const { s, dir, posts } = await supernet({ leave: 503 });
  const leave = `${dir}/portal-leave-pending.json`;
  await writeFile(leave, JSON.stringify({ machineId: "m-old", agentToken: "SYNTHETIC-old" }), { mode: 0o600 });
  assert.equal((await s.releaseUnappliedEnrollment(ENROLLMENT, "https://portal.test")).pending, true);
  assert.equal((await s.releaseUnappliedEnrollment({ ...ENROLLMENT, machineId: "m-two", agentToken: "SYNTHETIC-two" }, "https://portal.test")).pending, true);
  const file = `${dir}/portal-release-pending.json`;
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).map((x) => [x.machineId, x.reason]), [["m-new", "join-not-applied"], ["m-two", "join-not-applied"]]);
  assert.equal(JSON.parse(await readFile(leave, "utf8")).machineId, "m-old", "the computer's own pending leave is untouched");
  // Back online: both released, the list is gone.
  s.fetch = async (url, init) => { posts.push({ url, auth: init.headers.Authorization }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  assert.deepEqual(await s.retryPortalReleases(), { pending: 0 });
  assert.equal(await exists(file), false);
});
