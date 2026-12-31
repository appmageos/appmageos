// A container update that fails, or is cut off by a log out or a crash, leaves the version before working. Only its definition
// used to be put back: the tag in it already meant the new image, nobody looked whether the new one ran, and nothing was
// put back when the session ended half way. app-center/docs/usage.md, "Containers".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AppCenterService from "../src/server/services/AppCenterService.js";

const TAG = "docker.io/library/web:1.29", REPO = "docker.io/library/web";
const catalog = { schemaVersion: 1, containers: [{ id: "web", name: "Web", image: TAG }] };

/** Podman and the user's systemd, with the rules that matter here: a pull moves the tag, and an image nothing names any more is not found. */
class Host {
  constructor(home) { Object.assign(this, { home, tags: new Map(), images: new Map(), container: null, registry: null, refuse: {}, calls: [], starts: 0 }); }
  image(id, extra = {}) { this.images.set(id, { id, digest: `sha256:${id.repeat(8)}`, works: true, ...extra }); return id; }
  find(ref) {
    if (this.images.has(ref)) return this.images.get(ref);
    const [repository, digest] = ref.split("@");
    const named = [...this.tags].filter(([tag]) => tag.startsWith(`${repository}:`)).map(([, id]) => this.images.get(id));
    return digest ? named.find(image => image.digest === digest) : this.images.get(this.tags.get(ref));
  }
  run = async (command, args, options = {}) => {
    this.calls.push([command, ...args].join(" "));
    const [kind, action, ...rest] = args, fail = (text) => { throw Object.assign(new Error(text), { code: 125 }); };
    if (command === "systemctl") {
      if (args.includes("show")) return { stdout: "loaded\n" };
      if (["restart", "start"].includes(action)) {
        const image = this.find(/^Image=(.+)$/m.exec(fs.readFileSync(path.join(this.home, ".config/containers/systemd/appmage-web.container"), "utf8"))[1]);
        if (!image) fail("no such image");
        this.container = { Id: `c${this.starts += 1}`, Image: image.id, image };
      } else if (action === "stop") this.container = null;
      return { stdout: "" };
    }
    if (kind === "container" && action === "inspect") {
      if (!this.container) fail("no such container");
      const { image, ...container } = this.container;
      return { stdout: JSON.stringify([{ ...container, State: { Running: image.works, Status: image.works ? "running" : "exited", ...(image.health ? { Health: { Status: image.health } } : {}) } }]) };
    }
    if (kind === "image" && action === "pull") {
      if (this.refuse.pull) fail("no space left on device");
      if (this.onPull) await this.onPull(options.onChild);
      this.tags.set(rest.at(-1), this.registry);
    } else if (kind === "image" && action === "inspect") {
      const image = this.find(rest[0]);
      if (!image) fail("no such image");
      return { stdout: JSON.stringify([{ Id: image.id, RepoDigests: [`${REPO}@${image.digest}`] }]) };
    } else if (kind === "image" && action === "tag") this.tags.set(rest[1], rest[0]);
    else if (kind === "image" && action === "rm") {
      const id = this.tags.get(rest[0]);
      this.tags.delete(rest[0]);
      if (id && ![...this.tags.values()].includes(id) && this.container?.Image !== id) this.images.delete(id);
    }
    return { stdout: "" };
  };
}

function build(t, { wasRunning = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oci-update-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const host = new Host(home), tasks = [];
  const session = () => {
    const center = Object.create(AppCenterService.prototype), log = { info() {}, warn() {}, debug() {}, error() {} };
    const runner = { createTask: (type, message) => { const task = { id: String(tasks.length), type, message, metadata: {} }; tasks.push(task); return task; }, updateTask() {}, broadcastTasks() {}, bindTaskProcess: async () => {}, markCancelled: task => { Object.assign(task, { status: "cancelled", message: "Operation cancelled by user" }); } };
    Object.defineProperty(center, "log", { value: log });
    Object.assign(center, { userEnv: { HOME: home, USER: "u" }, statePath: path.join(home, "state.json"), operationQueue: [], runningOperations: 0, maxConcurrentOperations: 2, run: host.run,
      appServer: { getService: async () => runner }, enabledRepository: async () => ({ id: "appmage-containers" }), loadManagedCatalog: async () => catalog, inventoryChanged: async () => {}, checkDiskSpace: async () => {} });
    const oci = center.providers.get("oci");
    oci.settling = { interval: 2, stable: 10, limit: 200 };
    return { center, oci };
  };
  const { center, oci } = session();
  const done = async () => { for (let i = 0; i < 1000 && !tasks.at(-1).endTime; i++) await new Promise(resolve => setTimeout(resolve, 2)); return tasks.at(-1); };
  const quadlet = () => fs.readFileSync(oci.ociQuadletPath("web"), "utf8");
  const record = async () => (await center.readState()).ociContainers.web;
  /** Installed as an earlier version of App Center did it: by the tag alone. */
  const old = async () => {
    host.tags.set(TAG, host.image("aaaaaaaa"));
    const installed = oci.validateOciCatalogRecord(catalog.containers[0]);
    await oci.writeOciQuadlet(installed);
    await center.writeState({ ociContainers: { web: { ...installed, installed: true, installedAt: 5 } } }, "ociContainers", "web");
    if (wasRunning) await host.run("systemctl", ["--user", "restart", "appmage-web.service"]);
  };
  const next = (extra) => { host.registry = host.image("bbbbbbbb", extra); };
  return { host, oci, center, session, done, quadlet, record, old, next, tasks };
}

test("Update is offered when the catalog names another image, and only then", async (t) => {
  const it = build(t);
  await it.old();
  it.center.loadCurationPolicy = async () => ({ entries: [] });
  assert.deepEqual(await it.oci.updates(), []);
  assert.equal((await it.oci.browse())[0].updateAvailable, false);
  const newer = { ...catalog, containers: [{ ...catalog.containers[0], image: "docker.io/library/web:1.30" }] };
  it.center.loadManagedCatalog = async () => newer;
  const [offered] = await it.oci.updates();
  assert.deepEqual([offered.id, offered.updateAvailable, offered.installedVersion, offered.version, offered.running], ["web", true, "1.29", "1.30", true]);
  assert.equal((await it.oci.browse())[0].updateAvailable, true);
  it.next();
  await it.oci.updateOci("web");
  assert.equal((await it.done()).status, "completed");
  assert.deepEqual(await it.oci.updates(), [], "done, so nothing is offered any more");
  it.center.loadManagedCatalog = async () => { throw new Error("offline"); };
  await assert.rejects(it.oci.updates(), /offline/, "no answer is not \"no updates\"");
});

test("cancelling the download leaves the version that runs", async (t) => {
  const it = build(t);
  await it.old(); it.next();
  const before = it.quadlet();
  let child = null;
  it.host.onPull = async (onChild) => { onChild(child = {}); it.tasks.at(-1).cancelRequested = true; throw Object.assign(new Error("Command failed: podman image pull"), { signal: "SIGTERM" }); };
  await it.oci.updateOci("web");
  const task = await it.done();
  assert.ok(child, "the download is a process the task can stop");
  assert.deepEqual([task.status, task.error], ["cancelled", undefined]);
  assert.equal(it.quadlet(), before);
  assert.equal(it.host.container.Image, "aaaaaaaa");
});

test("an update runs the new version, by its content, and lets the old image go", async (t) => {
  const it = build(t);
  await it.old(); it.next();
  await it.oci.updateOci("web");
  assert.equal((await it.done()).status, "completed");
  assert.equal(it.host.container.Image, "bbbbbbbb");
  assert.match(it.quadlet(), /^Image=docker\.io\/library\/web@sha256:b+$/m);
  assert.equal(it.host.images.has("aaaaaaaa"), false);
  assert.equal((await it.record()).updating, undefined);
});

for (const [name, extra] of [["stops at once", { works: false }], ["fails its own health check", { health: "unhealthy" }]]) {
  test(`a new version that ${name}: the one before runs again, although the tag has moved`, async (t) => {
    const it = build(t);
    await it.old(); it.next(extra);
    await it.oci.updateOci("web");
    const task = await it.done();
    assert.equal(task.status, "failed");
    assert.equal(task.metadata.problemCode, "UPDATE_UNDONE");
    assert.equal(it.host.container.Image, "aaaaaaaa");
    assert.equal(it.host.container.image.works, true);
    const record = await it.record();
    assert.equal(record.updating, undefined);
    assert.equal(record.installedAt, 5);
    // It can be stopped, started and updated again.
    await it.oci.controlOci("web", "stop");
    await it.oci.controlOci("web", "start");
    assert.equal(it.host.container.Image, "aaaaaaaa");
    it.next({ works: true, health: undefined });
    await it.oci.updateOci("web");
    assert.equal((await it.done()).status, "completed");
    assert.equal(it.host.container.Image, "bbbbbbbb");
  });
}

test("a download that fails doesn't touch the running one", async (t) => {
  const it = build(t);
  await it.old(); it.next(); it.host.refuse.pull = true;
  await it.oci.updateOci("web");
  assert.equal((await it.done()).metadata.problemCode, "UPDATE_UNDONE");
  assert.equal(it.host.starts, 1);
});

test("cut off half way: the next session puts the version before back, and says nothing is left to do", async (t) => {
  for (const stillRunning of [false, true]) {
    const it = build(t);
    await it.old(); it.next();
    it.oci.restartAndCheck = () => { if (stillRunning) return it.host.run("systemctl", ["--user", "restart", "x"]).then(() => new Promise(() => {})); it.host.container = null; return new Promise(() => {}); };
    await it.oci.updateOci("web");
    for (let i = 0; i < 500 && !/@sha256:b/.test(it.quadlet()); i++) await new Promise(resolve => setTimeout(resolve, 2));
    await new Promise(resolve => setTimeout(resolve, 10));
    const { oci } = it.session();
    assert.equal(JSON.stringify(await oci.installed()).includes("updating"), false, "the undo record is not shown to anybody");
    await oci.initialize();
    assert.match(it.quadlet(), /@sha256:a+$/m);
    assert.equal((await it.record()).updating, undefined);
    assert.equal(it.host.container?.Image, stillRunning ? "aaaaaaaa" : undefined);
    await oci.controlOci("web", "start");
    assert.equal(it.host.container.Image, "aaaaaaaa");
  }
});

test("when the version before doesn't run either, that is said, not success", async (t) => {
  const it = build(t);
  await it.old(); it.next({ works: false });
  it.host.images.get("aaaaaaaa").works = true;
  const { restartAndCheck } = it.oci;
  let first = true;
  it.oci.restartAndCheck = async function (id) { if (!first) throw new Error("port in use"); first = false; return restartAndCheck.call(this, id); };
  await it.oci.updateOci("web");
  const task = await it.done();
  assert.equal(task.metadata.problemCode, "UPDATE_NOT_UNDONE");
  assert.match((await it.record()).updating.quadlet, /@sha256:a/, "and it is tried again at the next start");
});

test("a stopped container stays stopped through an update", async (t) => {
  const it = build(t, { wasRunning: false });
  await it.old(); it.next();
  await it.oci.updateOci("web");
  assert.equal((await it.done()).status, "completed");
  assert.equal(it.host.container, null);
  assert.match(it.quadlet(), /@sha256:b/);
});

test("an automatic update of a stopped container starts the new version once and stops it again", async (t) => {
  const it = build(t, { wasRunning: false });
  await it.old(); it.next();
  await it.oci.updateOci("web", { automatic: true, waitForResult: true });
  assert.equal(it.host.starts, 1);
  assert.equal(it.host.container, null);
  assert.match(it.quadlet(), /sha256:b+$/m);
  assert.equal(it.tasks.at(-1).metadata.automatic, true);
  const last = it.host.calls.filter(call => /^systemctl --user (start|restart|stop|reset-failed)/u.test(call)).slice(-2);
  assert.deepEqual(last, ["systemctl --user stop appmage-web.service", "systemctl --user reset-failed appmage-web.service"], "a program that ends with an error code when stopped isn't a failed one");
});

test("an automatic update to a version that doesn't run leaves the one before, stopped", async (t) => {
  const it = build(t, { wasRunning: false });
  await it.old(); it.next({ works: false });
  await assert.rejects(it.oci.updateOci("web", { automatic: true, waitForResult: true }), { code: "UPDATE_UNDONE" });
  assert.equal(it.host.container, null);
  assert.match(it.quadlet(), /sha256:a+$/m);
});

test("an automatic update never touches a container that runs", async (t) => {
  const it = build(t);
  await it.old(); it.next();
  const before = it.quadlet();
  await assert.rejects(it.oci.updateOci("web", { automatic: true, waitForResult: true }), { code: "NOT_AUTOMATIC", answer: { wait: "in-use" } });
  assert.equal(it.tasks.at(-1).status, "cancelled", "not a failure on the app's card");
  assert.doesNotMatch(it.tasks.at(-1).message, /by user/, "nobody cancelled it");
  assert.equal(it.quadlet(), before);
  assert.equal(it.host.container.Image, "aaaaaaaa");
});

test("a container the person starts during the download keeps running, unchanged", async (t) => {
  const it = build(t, { wasRunning: false });
  await it.old(); it.next();
  it.host.onPull = () => it.host.run("systemctl", ["--user", "restart", "appmage-web.service"]);
  await assert.rejects(it.oci.updateOci("web", { automatic: true, waitForResult: true }), { code: "APP_IN_USE" });
  assert.equal(it.host.container.Image, "aaaaaaaa");
  assert.equal(it.host.starts, 1, "only the person's start");
  assert.match(it.quadlet(), /sha256:a+$/m);
  assert.equal((await it.record()).updating, undefined);
});

test("a session that ends during the trial start doesn't leave a stopped container running", async (t) => {
  const it = build(t, { wasRunning: false });
  await it.old(); it.next();
  let cut;
  const during = new Promise(resolve => { cut = resolve; });
  it.oci.restartAndCheck = async () => { await it.host.run("systemctl", ["--user", "restart", "appmage-web.service"]); cut(); await new Promise(() => {}); };
  it.oci.updateOci("web", { automatic: true }).catch(() => {});
  await during;
  const next = it.session();
  await next.oci.undoCutOffUpdate("web");
  assert.equal(it.host.container, null);
  assert.match(it.quadlet(), /sha256:a+$/m);
  assert.equal((await it.record()).updating, undefined);
});

test("a line without updates is named on what is installed already, from the saved catalog", async (t) => {
  const it = build(t);
  await it.old();
  let asked;
  it.center.loadManagedCatalog = async (_repository, _name, maxAge, options) => { asked = [maxAge, options]; return { ...catalog, containers: [{ ...catalog.containers[0], supportEnded: true }] }; };
  assert.equal((await it.oci.installed())[0].supportEnded, true);
  assert.deepEqual(asked, [Infinity, { offline: true }]);
  const line = (extra) => { it.center.loadManagedCatalog = async () => ({ ...catalog, containers: [{ ...catalog.containers[0], supportEnded: true, successor: "web-2" }, ...extra] }); };
  line([{ id: "web-2" }]);
  assert.equal((await it.oci.installed())[0].successor, "web-2");
  line([]);
  assert.equal((await it.oci.installed())[0].successor, null, "one that isn't offered can't be installed");
  it.center.loadManagedCatalog = async () => ({ ...catalog, containers: [], retired: ["web"] });
  assert.equal((await it.oci.installed())[0].supportEnded, true, "gone from the catalog");
  it.center.loadManagedCatalog = async () => { throw new Error("offline"); };
  assert.equal((await it.oci.installed())[0].supportEnded, false);
});
