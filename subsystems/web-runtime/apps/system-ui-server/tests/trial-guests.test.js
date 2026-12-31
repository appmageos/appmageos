// Trial guests on a host for trials (cloud-try-compute-pool.md §9.4, "Without a signed-in owner"): the host's mark, the
// agent's record of what it made, and what both allow through the portal's commands. Nobody is signed in here.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeIncus } from "./helpers/fake-incus.js";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import CommandExecutionService from "../src/server/services/CommandExecutionService.js";
import RemoteSessionService from "../src/server/services/RemoteSessionService.js";
import { TrialGuests, MADE_KEY } from "../src/server/services/machines/trial-guests.js";

const code = (value) => (error) => { assert.equal(error.code, value, error.message); return true; };
const NOBODY = code("SESSION_NOT_ANSWERING");
const NAME = "am-try-0a1b2c3d4e5f";
const IMAGE = "f".repeat(64); // the fingerprint of the image a guest is made from
const NET = { network: "appmage-trial" };

/** The machine agent of a host: its real services over a fake Incus, with nobody signed in. */
async function host(t, { mark = { trialUser: "try-agent" }, incus = fakeIncus(), root = process.getuid() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "trial-guests-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const etc = join(dir, "etc"), hostFile = join(etc, "trial-host.json"), file = join(dir, "trial-guests.json");
  await mkdir(etc, { mode: 0o755 });
  if (mark) await writeFile(hostFile, typeof mark === "string" ? mark : JSON.stringify(mark), { mode: 0o644 });
  const uids = { "try-agent": 1201, ann: 1000, "appmage-agent": 960 };
  const make = async () => {
    const jobs = new CommandExecutionService({}, { incusProvider: incus, trialGuests: { hostFile, file, root } });
    Object.assign(jobs, { networkLockDir: dir, quarantinePath: join(dir, "quarantine.json"), _hostAddresses: () => ["192.168.1.42/32"], osCfg: [] });
    jobs._runOsCfg = async (args) => { jobs.osCfg.push(args); throw new Error("no user runtime"); };
    jobs._ensureAppMageOsImage = async () => ({ ok: true, fingerprint: IMAGE });
    jobs._listSystemUsers = async () => [{ username: "try-agent", uid: 1201 }, { username: "ann", uid: 1000 }];
    jobs._resolveUserUid = async (name) => { if (!(name in uids)) throw new Error("no such user"); return uids[name]; };
    const screens = [], sessions = {};
    const remote = { about: async (id) => sessions[id] || null, remember: async (id, desktop) => { if (sessions[id]) sessions[id].desktop = desktop; }, closeSession: async () => ({ ok: true }), showDesktop: async () => {},
      requestSession: async (p) => { screens.push(p.vmName || p.username || null); sessions[p.sessionId] = { mode: p.mode, username: p.username || null, vmName: p.vmName }; return { ok: true }; }, reconnectSession: async () => ({ ok: true }) };
    const agent = new AgentConnectionService({ getService: async (name) => ({ RemoteSessionService: remote, CommandExecutionService: jobs })[name] || null }, {});
    const gate = await agent._desktops();
    const signedIn = { here: false };
    Object.assign(gate, { sessionRoot: join(dir, "sessions"), administrator: async () => null, who: { uidOf: async (name) => uids[name], atScreen: async () => false, hasDesktop: async () => signedIn.here } });
    t.after(() => gate.stop());
    const command = (type, payload) => agent._executeCommand(type, payload);
    const job = (step, payload = {}, more = {}) => command("execute-job", { jobId: "j-1", operation: step.includes(".") ? step : `machines.instance.${step}`, payload: step.includes(".") ? payload : { name: NAME, ownerUser: "try-agent", ...payload }, ...more });
    return { jobs, agent, gate, job, command, screens, signedIn, guests: jobs.trialGuests };
  };
  const agent = await make();
  const record = async () => JSON.parse(await readFile(file, "utf8")).guests;
  const create = (at = agent, extra = {}) => at.job("create", { source: { type: "image", alias: "appmageos-0.4" }, hardware: { cpu: { cores: 4 }, memory: { sizeString: "8GiB" }, disk: { sizeString: "40GiB" }, gpu: { type: "virgl" } }, ...extra });
  const start = async (at = agent) => {
    const { revision } = await at.job("machines.network.ensure", { ...NET, site: { notApplicable: true } });
    return at.job("start", { ...NET, networkRevision: revision });
  };
  return { ...agent, dir, etc, hostFile, file, incus, record, create, start, again: make };
}

test("on a host for trials the agent makes, starts, shows and removes its own guest with nobody signed in", async (t) => {
  const h = await host(t);
  assert.deepEqual(await h.create(), { ok: true, name: NAME, status: "created" });
  const [entry] = await h.record();
  assert.equal(entry.uuid, h.incus.instances[NAME].config["volatile.uuid"]);
  assert.deepEqual([entry.name, entry.user, entry.jobId], [NAME, "try-agent", "j-1"]);
  assert.equal((await stat(h.file)).mode & 0o777, 0o600);
  await h.job("config", { set: { "user.appmage.provision": "ref" } });
  assert.equal((await h.start()).status, "started");
  const screen = { sessionId: "s1", mode: "vm", vmName: NAME, targetUsername: "try-agent" };
  await h.command("ask-remote-session", screen);
  await h.command("create-remote-session", screen);
  await h.command("reconnect-remote-session", { sessionId: "s1", mode: "vm", vmName: NAME });
  assert.deepEqual(h.screens, [NAME]);
  await h.job("restart");
  await h.job("stop", { force: true });
  assert.equal((await h.job("destroy")).status, "destroyed");
  assert.equal(h.incus.instances[NAME], undefined);
  assert.deepEqual(await h.record(), [], "the record goes with the guest");
  assert.deepEqual(h.jobs.osCfg, [], "never through a person's Machines");
  assert.ok((await h.create()).ok, "the name can be used again");
});

test("it is still its guest after the agent starts again", async (t) => {
  const h = await host(t);
  await h.create();
  const later = await h.again();
  assert.equal((await h.start(later)).status, "started");
  assert.equal((await later.job("destroy")).status, "destroyed");
});

// ── refused ──

test("without the host's mark nothing is made, and a guest made before is not touched or shown", async (t) => {
  const none = await host(t, { mark: null });
  await assert.rejects(none.create(), NOBODY);
  assert.deepEqual(none.incus.writes, []);
  const h = await host(t);
  await h.create();
  await rm(h.hostFile);
  for (const step of ["start", "stop", "restart", "config", "destroy"]) await assert.rejects(h.job(step), NOBODY, step);
  await assert.rejects(h.command("ask-remote-session", { sessionId: "s1", mode: "vm", vmName: NAME }), NOBODY);
});

test("a mark that somebody else could have written is none", async (t) => {
  const refused = async (h, why) => { await assert.rejects(h.create(), NOBODY, why); assert.deepEqual(h.incus.writes, [], why); };
  await refused(await host(t, { root: process.getuid() + 1 }), "not root's");
  for (const mark of ["not json", "null", "[]", "{}", { trialUser: "" }, { trialUser: "root" }, { trialUser: ["try-agent"] }, { trialUser: "../x" }]) await refused(await host(t, { mark }), JSON.stringify(mark));
  for (const mode of [0o664, 0o646]) { const h = await host(t); await chmod(h.hostFile, mode); await refused(h, `file ${mode.toString(8)}`); }
  for (const mode of [0o775, 0o757]) { const h = await host(t); await chmod(h.etc, mode); await refused(h, `folder ${mode.toString(8)}`); }
  const link = await host(t, { mark: null });
  await writeFile(join(link.dir, "own.json"), JSON.stringify({ trialUser: "try-agent" }));
  await symlink(join(link.dir, "own.json"), link.hostFile);
  await refused(link, "a link");
  const folder = await host(t, { mark: null });
  await mkdir(folder.hostFile);
  await refused(folder, "a folder");
});

test("on a marked host a person's own machine stays theirs, whatever the request or its config says", async (t) => {
  const incus = fakeIncus({ instances: { box: { status: "Running", config: { "volatile.uuid": "u-1", "user.appmage.owner": "try-agent", "user.appmage.workload": "Trials", "user.appmage.managed_by": "command-execution-service", [MADE_KEY]: "a".repeat(64) } }, [NAME]: { status: "Running", config: { "volatile.uuid": "u-2" } } } });
  const h = await host(t, { incus });
  for (const name of ["box", NAME]) {
    for (const ownerUser of ["try-agent", "ann", null]) {
      for (const step of ["start", "stop", "restart", "config", "destroy"]) await assert.rejects(h.job(step, { name, ownerUser, ...NET, trialGuest: true, trialUser: "try-agent" }), NOBODY, `${step} ${name}`);
      await assert.rejects(h.command("ask-remote-session", { sessionId: "s1", mode: "vm", vmName: name, ownerUser, trialGuest: true }), NOBODY);
    }
  }
  // The job's own word, or a field beside it, is not the gate's.
  await assert.rejects(h.command("execute-job", { operation: "machines.instance.destroy", trialGuest: true, payload: { name: "box" } }), NOBODY);
  await assert.rejects(h.jobs.executeJob({ operation: "machines.instance.destroy", payload: { name: "box" } }, { trialGuest: true }), code("NOT_A_TRIAL_GUEST"), "looked at again before it is done");
  await assert.rejects(h.create(), /already exists/u, "a name that is taken is not taken over");
  assert.deepEqual(incus.writes, []);
  assert.deepEqual(Object.keys(incus.instances), ["box", NAME]);
});

test("a new one is made without a question only in the trial account, and a guest answers to its own account only", async (t) => {
  const h = await host(t);
  await assert.rejects(h.create(h, { ownerUser: "ann" }), NOBODY);
  await assert.rejects(h.create(h, { ownerUser: null, username: "ann" }), NOBODY);
  await h.create();
  for (const step of ["start", "destroy"]) await assert.rejects(h.job(step, { ownerUser: "ann" }), NOBODY);
  await assert.rejects(h.command("ask-remote-session", { sessionId: "s1", mode: "vm", vmName: NAME, ownerUser: "ann" }), NOBODY);
  // The mark names another account now: what was made for the first one is still that one's, a new one isn't made in it.
  await writeFile(h.hostFile, JSON.stringify({ trialUser: "ann" }));
  await assert.rejects(h.create(h, { name: "am-try-2" }), NOBODY);
});

test("a machine that took a guest's name is not that guest", async (t) => {
  const h = await host(t);
  await h.create();
  const { config } = h.incus.instances[NAME];
  h.incus.instances[NAME] = { status: "Running", config: { ...config, "volatile.uuid": "another" } };
  for (const step of ["start", "stop", "destroy"]) await assert.rejects(h.job(step), NOBODY, step);
  await assert.rejects(h.command("ask-remote-session", { sessionId: "s1", mode: "vm", vmName: NAME }), NOBODY);
  const { data } = await h.job("machines.instance.list", { allowedUsers: ["try-agent"] });
  assert.deepEqual(data.map((vm) => [vm.runtimeName, vm.needsAdministrator]), [[NAME, true]]);
});

test("a record or an Incus that can't be read is no yes", async (t) => {
  const h = await host(t);
  await h.create();
  const saved = await readFile(h.file, "utf8");
  for (const broken of ["{", "[]", '{"guests":{}}']) {
    await writeFile(h.file, broken);
    await assert.rejects(h.job("destroy"), NOBODY, broken);
    await assert.rejects(h.create(h, { name: "am-try-2" }), undefined, broken);
    assert.equal(await readFile(h.file, "utf8"), broken, "not written over");
  }
  await writeFile(h.file, saved);
  const { getInstance } = h.incus;
  h.incus.getInstance = async () => { throw new Error("socket closed"); };
  await assert.rejects(h.job("destroy"), NOBODY);
  h.incus.getInstance = getInstance;
  assert.equal((await h.job("destroy")).status, "destroyed");
});

test("the mark widens nothing else: the host's own screens, its owner's answer and the administrator's setting", async (t) => {
  const h = await host(t);
  await h.create();
  for (const mode of ["shadow", "input"]) await assert.rejects(h.command("ask-remote-session", { sessionId: `x-${mode}`, mode, username: "try-agent" }), code("NOT_AT_SCREEN"));
  h.gate.who.atScreen = async () => true;
  for (const mode of ["shadow", "input"]) await assert.rejects(h.command("create-remote-session", { sessionId: `y-${mode}`, mode, username: "try-agent" }), (e) => ["SESSION_NOT_ANSWERING", "DESKTOP_NOT_ALLOWED"].includes(e.code));
  assert.deepEqual(h.screens, []);
  // The account's session is there: it is asked like any other, and its no counts.
  await mkdir(join(h.dir, "sessions", "1201"), { recursive: true });
  await writeFile(join(h.dir, "sessions", "1201", "device-channel.sock"), "");
  const asked = [];
  h.gate._talk = async (id, socket, question) => { asked.push(question.machine); throw Object.assign(new Error("no"), { code: "DESKTOP_NOT_ALLOWED" }); };
  h.gate.machinesOf = async () => [NAME];
  await assert.rejects(h.job("destroy"), code("DESKTOP_NOT_ALLOWED"));
  assert.deepEqual(asked, [NAME]);
});

test("a trial's guest is made from an image only, and starts on its isolated network only", async (t) => {
  const h = await host(t);
  await h.create(h, { ephemeral: true, mounts: [{ host: "/etc", container: "/mnt" }], devices: { x: { type: "disk", source: "/" } }, runtimeType: "incus-container", security: { nesting: true }, usbDevices: [{ vendorId: "1", productId: "2" }],
    source: { type: "iso", isoPath: "/etc/shadow", alias: "appmageos-0.4" }, hardware: { cpu: { cores: "all" }, memory: { sizeString: "lots" }, disk: { sizeString: "40GiB", pool: "other" }, gpu: { type: "passthrough" } } });
  assert.deepEqual(h.incus.instances[NAME].spec, { runtimeType: "incus-vm", ephemeral: false, source: { type: "image", fingerprint: IMAGE }, hardware: { cpu: { cores: 2 }, memory: { sizeString: "4GiB" }, disk: { sizeString: "40GiB" }, gpu: { type: "virgl" } } });
  await assert.rejects(h.create(h, { name: "am-try-2", source: { type: "none" } }), code("IMAGE_REQUIRED"));
  for (const payload of [{}, NET, { ...NET, networkRevision: "a".repeat(64) }]) await assert.rejects(h.job("start", payload), code("NETWORK_NOT_ISOLATED"));
  await assert.rejects(h.job("restart"), code("NETWORK_NOT_ISOLATED"));
  assert.equal(h.incus.writes.some(([what]) => ["start", "restart"].includes(what)), false);
});

// ── a stop in between ──

test("a stop between making a guest and recording it leaves one that can be removed, never started or shown", async (t) => {
  const h = await host(t);
  const { createInstance } = h.incus;
  h.incus.createInstance = async function (spec) {
    assert.deepEqual((await h.record()).map((e) => [e.name, e.uuid]), [[NAME, null]], "written down before it is made");
    await createInstance.call(this, spec);
    throw new Error("the agent stopped here");
  };
  await assert.rejects(h.create(), /stopped here/u);
  h.incus.createInstance = createInstance;
  const later = await h.again();
  for (const step of ["start", "stop", "restart", "config"]) await assert.rejects(later.job(step, NET), NOBODY, step);
  await assert.rejects(later.command("ask-remote-session", { sessionId: "s1", mode: "vm", vmName: NAME }), NOBODY);
  await assert.rejects(h.create(later), /already exists/u);
  assert.deepEqual((await later.job("machines.instance.list", { allowedUsers: ["try-agent"] })).data.map((vm) => [vm.runtimeName, vm.needsAdministrator]), [[NAME, undefined]], "listed, so that the portal removes it");
  assert.equal((await later.job("destroy")).status, "destroyed");
  assert.deepEqual([h.incus.instances, await h.record()], [{}, []]);
});

test("an unfinished record is no claim on a machine that this job didn't make", async (t) => {
  for (const forged of [undefined, "", "b".repeat(64)]) {
    const h = await host(t);
    h.incus.createInstance = async () => { h.incus.instances[NAME] = { status: "Running", config: { "volatile.uuid": "u-1", ...(forged === undefined ? {} : { [MADE_KEY]: forged }) } }; throw new Error("stopped"); };
    await assert.rejects(h.create(), /stopped/u);
    const errors = [];
    h.guests.log = { error: (message, fields) => errors.push(fields), info() {}, warn() {} };
    await assert.rejects(h.job("destroy"), NOBODY);
    assert.equal(errors[0].name, NAME, "the administrator finds it in the log");
    assert.deepEqual((await h.job("machines.instance.list", { allowedUsers: ["try-agent"] })).data.map((vm) => vm.needsAdministrator), [true]);
    assert.ok(h.incus.instances[NAME]);
  }
});

test("a guest that couldn't be made leaves no record, and one that couldn't be removed keeps it", async (t) => {
  const h = await host(t);
  const { createInstance, deleteInstance } = h.incus;
  h.incus.createInstance = async () => { throw new Error("no space"); };
  await assert.rejects(h.create(), /no space/u);
  assert.deepEqual(await h.record(), []);
  h.incus.createInstance = createInstance;
  await h.create();
  h.incus.deleteInstance = async () => true;
  await assert.rejects(h.job("destroy"), code("STILL_THERE"));
  assert.equal((await h.record()).length, 1);
  h.incus.deleteInstance = deleteInstance;
  delete h.incus.instances[NAME]; // removed by an administrator: only the record is left
  assert.equal((await h.job("destroy")).status, "destroyed");
  assert.deepEqual(await h.record(), []);
});

test("jobs at the same moment: five guests are all recorded, and one name is made once", async (t) => {
  const h = await host(t);
  await Promise.all([1, 2, 3, 4, 5].map((n) => h.create(h, { name: `am-try-${n}` })));
  assert.deepEqual((await h.record()).map((e) => [e.name, Boolean(e.uuid)]).sort(), [1, 2, 3, 4, 5].map((n) => [`am-try-${n}`, true]));
  const twice = await Promise.allSettled([h.create(), h.create()]);
  assert.equal(twice.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(h.incus.writes.filter(([what, name]) => what === "create" && name === NAME).length, 1);
});

test("the record's value can't be set or taken away by a job", async (t) => {
  const h = await host(t);
  await h.create();
  await assert.rejects(h.job("config", { set: { [MADE_KEY]: "c".repeat(64) } }), /can be set/u);
  await assert.rejects(h.job("config", { unset: [MADE_KEY] }), /can be unset/u);
  assert.ok(new TrialGuests({ incus: h.incus }).root === 0, "only root's mark counts on a real computer");
});

/** The host with its real image fetching; `files` is what the web has, `got` what was asked for. */
async function withImages(t, options) {
  const h = await host(t, options);
  delete h.jobs._ensureAppMageOsImage;
  const disk = "https://portal.example/appmageos.qcow2", metadata = "https://portal.example/metadata.tar.xz";
  const files = { [disk]: "disk bytes", [metadata]: "metadata bytes" }, got = [];
  const fetchFile = h.jobs._downloadFile;
  h.jobs._downloadFile = async (url, to, how) => { got.push([url, how?.httpsOnly === true]); await writeFile(to, files[url]); };
  h.jobs.appServer = { getService: async () => ({ getPortalUrl: async () => "https://portal.example" }) };
  h.jobs._runIncus = async ([image, verb, ...paths]) => { assert.deepEqual([image, verb, paths.length], ["image", "import", 2]); return h.incus.importImage(...paths); };
  h.jobs.imagePlaces = [join(h.dir, "images")];
  const sha = (url) => createHash("sha256").update(files[url]).digest("hex");
  const both = () => createHash("sha256").update(files[metadata]).update(files[disk]).digest("hex");
  const image = { reference: "appmageos-0.4", vm: true, url: disk, metadataUrl: metadata, sha256: sha(disk), metadataSha256: sha(metadata), fingerprint: both() };
  return { ...h, image, got, files, disk, metadata, sha, both, fetchFile, pull: (extra = {}) => h.job("machines.image.pull", { ...image, ...extra }) };
}

test("an image has a plain name: no path, no option, on any computer", async (t) => {
  for (const mark of [null, { trialUser: "try-agent" }]) {
    const h = await withImages(t, { mark });
    for (const reference of ["appmageos/../../../../tmp/x", "../appmageos", "--appmageos", "-appmageos", ".appmageos", "appmageos x", "appmageos\nx", `appmageos${"x".repeat(200)}`]) {
      await assert.rejects(h.pull({ reference }), code("IMAGE_NAME_INVALID"), reference);
    }
    assert.deepEqual(h.got, []);
    assert.equal((await h.pull({ reference: "images:appmageos-0.4" })).status, "pulled");
    assert.deepEqual(h.incus.names, { "appmageos-0.4": h.both() });
  }
  const h = await host(t);
  for (const alias of ["../x", "--x", "a b"]) await assert.rejects(h.create(h, { source: { type: "image", alias } }), code("IMAGE_NAME_INVALID"), alias);
  await assert.rejects(h.record(), code("ENOENT"), "nothing was made");
});

test("a host for trials fetches an image only over https and with the digests of both files", async (t) => {
  const h = await withImages(t);
  const refused = {
    "no digest of the disk": { sha256: null }, "no digest of the metadata": { metadataSha256: null }, "no fingerprint": { fingerprint: null },
    "disk over http": { url: "http://portal.example/appmageos.qcow2" }, "metadata over http": { metadataUrl: "http://portal.example/metadata.tar.xz" },
    "a local file": { url: "file:///etc/shadow" }, "an option": { url: "-Kx" }, "no metadata": { metadataUrl: null }, "no address": { url: null, metadataUrl: null },
    "another name": { reference: "debian", metadataUrl: null }, "another server": { reference: "debian", url: null, metadataUrl: null, server: "https://images.example" },
  };
  for (const [what, extra] of Object.entries(refused)) await assert.rejects(h.pull(extra), code("IMAGE_NOT_VERIFIABLE"), what);
  assert.deepEqual(h.got, [], "nothing was fetched");
  await assert.rejects(h.pull({ sha256: "0".repeat(64) }), /digest mismatch/u);
  await assert.rejects(h.pull({ metadataSha256: "0".repeat(64) }), /digest mismatch/u);
  await assert.rejects(h.pull({ fingerprint: "0".repeat(64) }), /fingerprint mismatch/u);
  h.got.length = 0;
  assert.deepEqual(h.incus.images, {});
  assert.equal((await h.pull()).status, "pulled");
  assert.deepEqual(h.got, [[h.image.metadataUrl, true], [h.image.url, true]]);
});

test("a computer that is no host for trials fetches images as before, and checks the digests it is given", async (t) => {
  const h = await withImages(t, { mark: null });
  assert.equal((await h.pull({ sha256: null, metadataSha256: null, fingerprint: null })).status, "pulled");
  assert.equal((await h.pull({ sha256: null, metadataSha256: null, fingerprint: null })).status, "already_present", "without digests the name decides");
  await assert.rejects(h.pull({ metadataSha256: "0".repeat(64), fingerprint: null }), /digest mismatch/u);
  assert.equal(h.got.some(([, httpsOnly]) => httpsOnly), false);
});

test("fetching over https only asks nothing of a server without it", async (t) => {
  const h = await withImages(t);
  let asked = 0;
  const server = createServer((_request, response) => { asked += 1; response.end("x"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/x`;
  await assert.rejects(h.fetchFile.call(h.jobs, url, join(h.dir, "x"), { httpsOnly: true }), /Failed to download/u);
  assert.equal(asked, 0);
  await h.fetchFile.call(h.jobs, url, join(h.dir, "x"));
  assert.equal(await readFile(join(h.dir, "x"), "utf8"), "x");
});

test("an image is the one with the digests of the job, not the one that has its name", async (t) => {
  const h = await withImages(t);
  const stranger = "e".repeat(64); // under the right name, and not fetched by us
  Object.assign(h.incus.images, { [stranger]: { properties: {} } }); h.incus.names["appmageos-0.4"] = stranger;
  assert.equal((await h.pull()).status, "pulled");
  const first = h.both();
  assert.deepEqual(h.incus.names, { "appmageos-0.4": first });
  assert.ok(h.incus.images[stranger], "somebody else's image stays");
  assert.equal((await h.pull()).status, "already_present");
  const listed = (await h.job("machines.image.list", {})).images.find((i) => i.fingerprint === first);
  assert.deepEqual([listed.sha256, listed.metadataSha256], [h.image.sha256, h.image.metadataSha256]);

  // A guest runs while a corrected image comes out under the same name.
  const source = (image) => ({ source: { type: "image", alias: image.reference, ...image } });
  await h.create(h, source(h.image)); await h.start();
  assert.equal(h.incus.instances[NAME].spec.source.fingerprint, first);
  h.files[h.disk] = "corrected disk bytes";
  const corrected = { ...h.image, sha256: h.sha(h.disk), fingerprint: h.both() }, name = "am-try-ffffffffffff";
  await h.job("create", { name, ...source(corrected) });
  assert.deepEqual(h.incus.instances[name].spec.source, { type: "image", fingerprint: h.both() }, "the new guest has the corrected one");
  assert.deepEqual([h.incus.names["appmageos-0.4"], h.incus.images[first]], [h.both(), undefined]);
  assert.deepEqual([h.incus.instances[NAME].status, h.incus.instances[NAME].spec.source.fingerprint], ["Running", first], "the running one goes on");

  // It can't be had: no guest, and the name still stands for the last good one.
  await assert.rejects(h.job("create", { name: "am-try-eeeeeeeeeeee", ...source({ ...corrected, sha256: "0".repeat(64), fingerprint: "0".repeat(64) }) }), /digest mismatch/u);
  await assert.rejects(h.job("create", { name: "am-try-eeeeeeeeeeee", source: { type: "image", alias: "appmageos-0.4" } }), code("IMAGE_NOT_VERIFIABLE"));
  assert.deepEqual([h.incus.instances["am-try-eeeeeeeeeeee"], h.incus.names["appmageos-0.4"]], [undefined, h.both()]);
});

test("two jobs that want the same image fetch it once", async (t) => {
  const h = await withImages(t);
  const [one, two] = await Promise.all([h.pull(), h.pull()]);
  assert.deepEqual([one.fingerprint, two.fingerprint, h.got.length], [h.both(), h.both(), 2]);
});

test("an image that only claims the right digests in its own metadata is not taken for the right one", async (t) => {
  const h = await withImages(t);
  const liar = "d".repeat(64);
  h.incus.images[liar] = { properties: { "appmage.sha256": h.image.sha256, "appmage.metadata-sha256": h.image.metadataSha256 } };
  h.incus.names["appmageos-0.4"] = liar;
  await h.create(h, { source: { type: "image", alias: h.image.reference, ...h.image } });
  assert.equal(h.incus.instances[NAME].spec.source.fingerprint, h.both());
  assert.equal(h.incus.names["appmageos-0.4"], h.both());
});

test("an import that becomes another image than expected leaves nothing behind", async (t) => {
  const h = await withImages(t);
  const other = "c".repeat(64), kept = "b".repeat(64);
  h.incus.images[kept] = { properties: {} };
  h.jobs._runIncus = async () => { h.incus.images[other] = { properties: {} }; return `Image imported with fingerprint: ${other}\n`; };
  await assert.rejects(h.pull(), /not [0-9a-f]{64}/u);
  assert.deepEqual([Object.keys(h.incus.images), h.incus.names], [[kept], {}]);
});

test("the list of images says whether this is a host for trials", async (t) => {
  for (const [mark, expected] of [[{ trialUser: "try-agent" }, true], [null, false], ["not json", false]]) {
    const h = await host(t, { mark });
    assert.equal((await h.job("machines.image.list", {})).trialHost, expected, JSON.stringify(mark));
  }
});

// ── a container of our own image ──

const digestOf = (...parts) => createHash("sha256").update(parts.join("")).digest("hex");

/** A host whose portal and Root1 are stand-ins: Root1's answer comes with its entry in the record, as on a computer. */
async function containerHost(t, mark = { trialUser: "try-agent", containers: true }) {
  const h = await host(t, { mark });
  const place = { file: join(h.dir, "own.json"), owner: process.getuid() };
  await chmod(h.dir, 0o755);
  const release = { "container-metadata.tar.gz": "meta", "container-rootfs.squashfs": "root" };
  const fingerprint = digestOf("meta", "root"), fetched = [], state = { offline: false, asked: 0, release, fetched, fingerprint, place };
  const describe = (file, text) => ({ file, sha256: digestOf(text), size: text.length });
  state.record = (...fingerprints) => writeFile(place.file, JSON.stringify({ images: fingerprints.map((one) => ({ fingerprint: one })), withdrawn: [], highestRelease: 1 }), { mode: 0o644 });
  await state.record();
  Object.assign(h.jobs, {
    ownImages: place, imagePlaces: [h.dir], appServer: { getService: async () => ({ getPortalUrl: async () => "https://portal.invalid/" }) },
    _recordOwnImage: async () => {
      state.asked += 1;
      if (state.offline) throw Object.assign(new Error("exit 1"), { stderr: "The image could not be checked.\n" });
      await state.record(state.fingerprint);
      return { version: "0.4.0", fingerprint: state.fingerprint, metadata: describe("container-metadata.tar.gz", "meta"), rootfs: describe("container-rootfs.squashfs", state.corrected || "root") };
    },
    _downloadFile: async (url, target, options) => { fetched.push([url, options.httpsOnly]); await writeFile(target, release[url.split("/").at(-1)]); },
    _runIncus: async ([, , metadata, rootfs]) => {
      const said = await h.incus.importImage(metadata, rootfs);
      for (const image of Object.values(h.incus.images)) Object.assign(image, { type: "container", properties: { os: "AppMageOS", ...image.properties } });
      return said;
    },
  });
  const create = (name = NAME, version = "0.4.0") => h.job("create", { name, source: { type: "appmageos-container", version, alias: "x", fingerprint: "f".repeat(64) }, runtimeType: "incus-vm", security: { nesting: true }, hardware: { cpu: { cores: 4 }, memory: { sizeString: "3GiB" }, disk: { sizeString: "8GiB" }, gpu: { type: "passthrough" } } });
  return { ...h, state, createContainer: create };
}

test("a container guest is made from the image root recorded; two at once fetch it once, and later ones need no portal", async (t) => {
  const h = await containerHost(t);
  await Promise.all([h.createContainer("am-try-1"), h.createContainer("am-try-2")]);
  const { spec, config } = h.incus.instances["am-try-1"];
  assert.deepEqual(spec, { runtimeType: "incus-container", ephemeral: false, source: { type: "image", fingerprint: h.state.fingerprint }, requireOwnImage: true, hardware: { cpu: { cores: 4 }, memory: { sizeString: "3GiB" }, disk: { sizeString: "8GiB" } } });
  assert.deepEqual([config["limits.processes"], config["boot.autostart"]], ["4096", "false"]);
  assert.deepEqual(h.state.fetched, ["container-metadata.tar.gz", "container-rootfs.squashfs"].map((file) => [`https://portal.invalid/artifacts/public/updates/releases/0.4.0/${file}`, true]));
  h.state.offline = true;
  await h.createContainer("am-try-3");
  assert.equal(h.state.asked, 1);
  assert.deepEqual((await h.job("machines.instance.list", { allowedUsers: ["try-agent"] })).data.map((one) => one.type), ["container", "container", "container"]);
});

test("without the portal, or with files the release doesn't describe, no container is made and none is recorded", async (t) => {
  const h = await containerHost(t);
  h.state.offline = true;
  await assert.rejects(h.createContainer(), (error) => code("IMAGE_REFUSED")(error) && /could not be checked/u.test(error.message));
  h.state.offline = false;
  h.state.release["container-rootfs.squashfs"] = "evil";
  await assert.rejects(h.createContainer(), code("IMAGE_REFUSED"));
  assert.deepEqual([h.incus.images, h.incus.instances, await h.record().catch(() => [])], [{}, {}, []]);
  for (const version of [null, "", "../x", "0.4.0/..", ["0.4.0"]]) await assert.rejects(h.createContainer(NAME, version), code("IMAGE_REQUIRED"));
});

test("an image under our name that root didn't record is not used", async (t) => {
  const h = await containerHost(t);
  const foreign = "e".repeat(64);
  h.incus.images[foreign] = { fingerprint: foreign, type: "container", properties: { os: "AppMageOS" } };
  h.incus.names["appmageos-container-0.4.0"] = foreign;
  await h.createContainer();
  assert.equal(h.incus.instances[NAME].spec.source.fingerprint, h.state.fingerprint);
  assert.deepEqual([h.incus.names["appmageos-container-0.4.0"], Boolean(h.incus.images[foreign])], [h.state.fingerprint, true], "the name moves, the image is not ours to remove");
});

test("an image taken off the list while guests run from it: they can be stopped and removed, new ones are refused", async (t) => {
  const h = await containerHost(t);
  await h.createContainer();
  await h.start();
  await h.state.record();   // Root1 OwnImageForget
  h.jobs._recordOwnImage = async () => { throw Object.assign(new Error("exit 1"), { stderr: "This image could not be verified, so it is not used." }); };
  await assert.rejects(h.createContainer("am-try-2"), code("IMAGE_REFUSED"));
  assert.equal(h.incus.instances[NAME].status, "Running");
  await assert.rejects(h.job("restart"), code("IMAGE_REFUSED"));
  await h.job("stop", { force: true });
  await assert.rejects(h.start(), code("IMAGE_REFUSED"));
  assert.equal(h.incus.instances[NAME].status, "Stopped", "a stopped one is not started again");
  assert.equal((await h.job("destroy")).status, "destroyed");
});

test("only the host's own mark allows containers; a job can't, and nothing is fetched for it", async (t) => {
  for (const containers of [undefined, false, "true", 1]) {
    const h = await containerHost(t, { trialUser: "try-agent", containers });
    await assert.rejects(h.createContainer(), code("CONTAINERS_NOT_ALLOWED"));
    assert.deepEqual([h.state.asked, h.state.fetched, h.incus.instances], [0, [], {}]);
    await h.create();   // a virtual machine is fine there
  }
});

test("a host that no longer allows containers starts and restarts none it has; they can be stopped and removed", async (t) => {
  const h = await containerHost(t);
  await h.createContainer();
  await h.start();
  await writeFile(h.guests.hostFile, JSON.stringify({ trialUser: "try-agent" }), { mode: 0o644 });
  await assert.rejects(h.job("restart"), code("CONTAINERS_NOT_ALLOWED"));
  await h.job("stop", { force: true });
  await assert.rejects(h.start(), code("CONTAINERS_NOT_ALLOWED"));
  assert.equal(h.incus.instances[NAME].status, "Stopped");
  assert.equal((await h.job("destroy")).status, "destroyed");
});

test("images imported here that the record no longer names are removed when a new one comes, also a corrected one's under the same name; a person's own stays", async (t) => {
  const h = await containerHost(t);
  await h.createContainer();
  const first = h.state.fingerprint, mine = "c".repeat(64);
  h.incus.images[mine] = { type: "container", properties: {} };
  h.incus.names["appmageos-container-mine"] = mine;
  // The same version again, with other content.
  h.state.release["container-rootfs.squashfs"] = h.state.corrected = "corrected";
  h.state.fingerprint = digestOf("meta", "corrected");
  await h.state.record();
  await h.createContainer("am-try-2");
  assert.deepEqual(Object.keys(h.incus.images).sort(), [mine, h.state.fingerprint].sort());
  assert.notEqual(first, h.state.fingerprint);
  assert.equal(h.incus.names["appmageos-container-0.4.0"], h.state.fingerprint);
});

// ── the picture of a container trial ──

const SCREEN = { sessionId: "s1", mode: "vm", vmName: NAME, agentManagerUrl: "https://relay.invalid", signalingToken: "canary-token", turnServer: { urls: ["turns:relay.invalid"], credential: "canary-turn" }, displayTarget: { width: 1280, height: 720 } };

/** A running container guest, and the real session service over a guest that answers with `state.answer`. */
async function containerScreen(t) {
  const h = await containerHost(t);
  await h.createContainer();
  await h.start();
  const asked = [], streamd = [], sessions = new Map(), logged = [];
  const guest = { answer: (action) => JSON.stringify({ ok: true, state: { open: "starting", reconnect: "media-restarting", resize: "resized", close: "closed" }[action] }) };
  const note = (...parts) => logged.push(JSON.stringify(parts));
  Object.assign(h.jobs.containerDesktops, { log: { info: note, warn: note, error: note }, exec: async (name, action, input, limits) => { asked.push([name, action, JSON.parse(input), limits]); return guest.answer(action); } });
  const registry = { async initialize() {}, get: (id) => sessions.get(id) || null, list: () => [...sessions.values()],
    async upsert(session) { sessions.set(session.sessionId, session); return session; }, async patch(id, patch) { sessions.set(id, { ...sessions.get(id), ...patch }); return sessions.get(id); }, async remove(id) { sessions.delete(id); } };
  const remote = new RemoteSessionService({ getService: async () => h.jobs }, { uid: 1000, registry, signalingBridge: {}, fakeRoot: {} });
  remote._sendStreamdControl = async (method) => { streamd.push(method); return { state: "ready" }; };
  const unmark = () => writeFile(h.hostFile, JSON.stringify({ trialUser: "try-agent" }), { mode: 0o644 });
  return { ...h, guest, asked, streamd, logged, remote, unmark, actions: () => asked.map(([, action]) => action) };
}

test("a container's desktop is opened, resized, shown again and closed in the guest; a virtual machine keeps its own way", async (t) => {
  const h = await containerScreen(t);
  assert.equal((await h.remote.requestSession(SCREEN)).state, "starting");
  await h.remote.resizeSession("s1", { width: 800, height: 600 });
  assert.equal((await h.remote.reconnectSession({ sessionId: "s1", signalingToken: "two", rejoin: true })).state, "media-restarting");
  assert.deepEqual(await h.remote.closeSession("s1"), { ok: true });
  assert.deepEqual([h.actions(), h.streamd, h.remote.listActive()], [["open", "resize", "reconnect", "close"], [], []]);
  const [name, , open, limits] = h.asked[0];
  assert.deepEqual([name, open.agentManagerUrl, open.signalingToken, open.displayTarget.width], [NAME, SCREEN.agentManagerUrl, SCREEN.signalingToken, 1280]);
  assert.ok(limits.deadlineMs <= 30_000 && limits.maxAnswer <= 4096);
  assert.equal(h.asked[2][2].signalingToken, "two");
  assert.doesNotMatch(h.logged.join(), /canary/u);
  await h.create(h, { name: "am-try-2" });
  await h.remote.requestSession({ ...SCREEN, sessionId: "s2", vmName: "am-try-2" });
  assert.deepEqual([h.streamd, h.asked.length], [["StreamControl:CreateSession"], 4]);
});

test("after the guest started again its desktop is opened anew, with the newest token", async (t) => {
  const h = await containerScreen(t);
  await h.remote.requestSession(SCREEN);
  const usual = h.guest.answer;
  h.guest.answer = (action) => (action === "reconnect" ? JSON.stringify({ ok: false, code: "NOT_FOUND" }) : usual(action));
  assert.equal((await h.remote.reconnectSession({ sessionId: "s1", signalingToken: "two" })).state, "starting");
  assert.deepEqual([h.actions(), h.asked[2][2].sessionId, h.asked[2][2].signalingToken], [["open", "reconnect", "open"], "s1", "two"]);
});

test("the mark, the record of the guest and root's record of the image are asked each time; closing works without the mark and the image", async (t) => {
  const h = await containerScreen(t);
  await h.remote.requestSession(SCREEN);
  const all = async (expected) => {
    for (const step of [() => h.remote.requestSession({ ...SCREEN, sessionId: "s9" }), () => h.remote.reconnectSession({ sessionId: "s1" }), () => h.remote.resizeSession("s1", {})]) await assert.rejects(step(), code(expected));
  };
  await h.state.record();
  await all("IMAGE_REFUSED");
  await h.state.record(h.state.fingerprint);
  await h.unmark();
  await all("CONTAINERS_NOT_ALLOWED");
  await h.state.record();
  await rm(h.hostFile);
  await h.remote.closeSession("s1");
  assert.deepEqual(h.actions(), ["open", "close"]);
});

test("a guest that is another one than the recorded one is neither shown nor told to close; a guest that is gone has nothing to close", async (t) => {
  const h = await containerScreen(t);
  await h.remote.requestSession(SCREEN);
  h.incus.instances[NAME].config["volatile.uuid"] = "someone-elses";
  await assert.rejects(h.remote.reconnectSession({ sessionId: "s1" }), code("NOT_A_TRIAL_GUEST"));
  await assert.rejects(h.remote.closeSession("s1"), code("NOT_A_TRIAL_GUEST"));
  assert.equal(h.remote.listActive().length, 1, "it stays listed");
  delete h.incus.instances[NAME];
  assert.deepEqual(await h.remote.closeSession("s1"), { ok: true });
  assert.deepEqual(h.actions(), ["open"]);
});

test("nothing a guest says but the known words reaches anybody", async (t) => {
  const h = await containerScreen(t);
  const evil = "<b>canary-guest</b>";
  const answers = [evil, "", "null", "[]", JSON.stringify({ ok: true, state: evil }), JSON.stringify({ ok: false, code: evil }), JSON.stringify({ ok: false, code: "constructor" }), JSON.stringify({ ok: "true", state: "starting" })];
  for (const answer of [...answers.map((text) => () => text), () => { throw new Error(evil); }]) {
    h.guest.answer = answer;
    await assert.rejects(h.remote.requestSession(SCREEN), (error) => code("GUEST_NO_ANSWER")(error) && !error.message.includes("canary"));
  }
  h.guest.answer = () => JSON.stringify({ ok: false, code: "SESSION_TAKEN", message: evil });
  await assert.rejects(h.remote.requestSession(SCREEN), (error) => code("SESSION_TAKEN")(error) && !error.message.includes("canary"));
  assert.doesNotMatch(h.logged.join(), /canary/u);
  assert.deepEqual(h.remote.listActive(), [], "no session is listed that did not open");
});

test("the guest is asked without a terminal and with nothing secret in the arguments; too much or no answer ends it", async (t) => {
  const { ContainerDesktops } = await import("../src/server/services/machines/container-desktops.js");
  const h = await containerScreen(t);
  const bin = join(h.dir, "bin"), said = join(h.dir, "said");
  await mkdir(bin);
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = `${bin}:${before}`;
  const desktops = new ContainerDesktops({ incus: h.incus, trialGuests: h.guests, ownImages: () => h.state.place, deadlineMs: 700 });
  const incus = async (body) => writeFile(join(bin, "incus"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${said}'\ncat > '${said}.in'\n${body}\n`, { mode: 0o755 });
  await incus(`echo '{"ok":true,"state":"starting"}'`);
  assert.equal(await desktops.open(NAME, SCREEN), "starting");
  const args = await readFile(said, "utf8");
  assert.match(args, /^exec\nam-try-0a1b2c3d4e5f\n--force-noninteractive\n/u);
  assert.doesNotMatch(args, /canary/u);
  assert.match(await readFile(`${said}.in`, "utf8"), /canary-token/u);
  await incus(`echo '{"ok":false,"code":"NOT_STARTED"}'; exit 1`);
  await assert.rejects(desktops.open(NAME, SCREEN), code("NOT_STARTED"));
  for (const body of ["exec sleep 20", "exec yes"]) {
    await incus(body);
    const started = Date.now();
    await assert.rejects(desktops.open(NAME, SCREEN), code("GUEST_NO_ANSWER"));
    assert.ok(Date.now() - started < 5000, body);
  }
});

test("the portal reads from a host's list of images whether its trials are containers, and has the image of a release fetched", async (t) => {
  const h = await containerHost(t);
  assert.equal((await h.job("machines.image.pull", { source: { type: "appmageos-container", version: "0.4.0" } })).fingerprint, h.state.fingerprint);
  const list = await h.job("machines.image.list");
  assert.deepEqual([list.trialContainers, list.images.map((one) => [one.fingerprint, one.own])], [true, [[h.state.fingerprint, true]]]);
  const machines = await host(t);
  assert.equal((await machines.job("machines.image.list")).trialContainers, false);
  await assert.rejects(machines.job("machines.image.pull", { source: { type: "appmageos-container", version: "0.4.0" } }), code("CONTAINERS_NOT_ALLOWED"));
});
