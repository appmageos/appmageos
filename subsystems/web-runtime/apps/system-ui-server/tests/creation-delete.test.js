// A creation project can be deleted: its folder goes to the Trash and it leaves the
// Projects list; an installed creation is refused unless the person keeps the installed copy;
// store submissions on the portal are never touched; restoring from the Trash brings it back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import CreationService from "../src/server/services/CreationService.js";
import { ProjectWorkspaceStore } from "../src/server/projects/ProjectWorkspaceStore.js";

process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url).pathname;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function setup({ installs = {} } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "creation-delete-"));
  const dataRoot = path.join(home, ".local", "share", "appmage", "projects");
  const store = new ProjectWorkspaceStore({ home, dataRoot, runtimeRoot: path.join(home, "run") });
  await store.ensureDefaultProject();
  const workspaces = {
    listWorkspaces: () => store.listWorkspaces(),
    createManagedProject: (input, options) => store.createManagedProject(input, options),
    removeWorkspace: (id) => store.removeWorkspace(id),
    adoptManagedProject: (id, options) => store.adoptManagedProject(id, options),
  };
  const appServer = {
    io: { emit() {} },
    getService: async (name) => ({
      ProjectWorkspaceService: workspaces,
      AppStoreService: { readInstalls: async () => installs },
    })[name],
  };
  const svc = new CreationService(appServer);
  Object.defineProperty(svc, "log", { value: quiet });
  svc.identity = { requireCurrentUser: () => ({ home }) };
  svc.env = { XDG_DATA_HOME: path.join(home, ".local", "share") };
  // No publication helper binary on a build host: a plain rename that refuses an existing target
  // (the primitive answers an errno: 0 moved, 17 EEXIST).
  svc.trashOptions = { renameNoReplace: async (from, to) => {
    const { lstat, rename } = await import("node:fs/promises");
    if (await lstat(to).catch(() => null)) return 17;
    await rename(from, to);
    return 0;
  } };
  const started = await svc.create({ kind: "widget", id: "clock-test", name: "Clock", request: "a clock widget" });
  return { home, svc, store, started };
}

const trashed = async (home) => readdir(path.join(home, ".local", "share", "Trash", "files")).catch(() => []);

test("deleting a draft moves it to the Trash and off the Projects list; create new brings it back", async () => {
  const { home, svc, store, started } = await setup();
  assert.equal(started.ok, true);
  const projectRoot = path.dirname(started.folder);
  const result = await svc.deleteProject({ project: started.project });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.deleted, true);
  assert.equal(await stat(projectRoot).catch(() => null), null, "the folder left the projects root");
  assert.deepEqual(await trashed(home), [path.basename(projectRoot)]);
  assert.ok(!(await store.listWorkspaces()).projects.some((p) => p.id === started.project));
  assert.equal(result.store, null);
  assert.match(result.next, /restore it from the Trash/iu);

  // Undo: the folder back from the Trash, then create new with the same project id.
  await mkdir(path.dirname(projectRoot), { recursive: true });
  const { rename } = await import("node:fs/promises");
  await rename(path.join(home, ".local", "share", "Trash", "files", path.basename(projectRoot)), projectRoot);
  const again = await svc.create({ kind: "widget", id: "clock-test", name: "Clock", request: "a clock widget", projectId: started.project });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.reused, true, "its creation.json and files are the ones restored");
  assert.ok((await store.listWorkspaces()).projects.some((p) => p.id === started.project && p.kind === "managed"));
});

test("an installed creation is refused unless the installed copy is kept; submissions stay on the store", async () => {
  const { home, svc, started } = await setup({ installs: { projects: { "clock-test": "widget-clock-test" } } });
  const dir = svc.stateDir("widget", "clock-test");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ kind: "widget", id: "clock-test", project: started.project, current: 1, previous: -1, versions: [1] }));
  const refused = await svc.deleteProject({ project: started.project });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "INSTALLED");
  assert.match(refused.error, /keepInstalled/u);
  assert.deepEqual(await trashed(home), [], "nothing moved");

  const kept = await svc.deleteProject({ project: started.project, keepInstalled: true });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(kept.installedKept.via, "deploy");
  assert.match(kept.store, /stay on the store/u);
  assert.ok(await stat(path.join(dir, "state.json")), "the installed copy's state is untouched");
});

test("the default project and folders registered from elsewhere are never deleted from here", async () => {
  const { svc, store } = await setup();
  const refused = await svc.deleteProject({ project: "default" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "PROTECTED");
  await assert.rejects(store.removeWorkspace("default"), { code: "PROTECTED" });
});

test("a project on another volume than the home's Trash still goes to the Trash (copied, then removed)", async () => {
  const { home, svc, started } = await setup();
  svc.trashOptions = { renameNoReplace: async () => 18 }; // EXDEV: XDG_DATA_HOME on its own volume, as on the dev image
  const projectRoot = path.dirname(started.folder);
  const result = await svc.deleteProject({ project: started.project });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await stat(projectRoot).catch(() => null), null);
  const copied = path.join(home, ".local", "share", "Trash", "files", path.basename(projectRoot), "creation", "creation.json");
  assert.ok(await stat(copied), "the whole folder is in the Trash");
  assert.ok(await stat(path.join(home, ".local", "share", "Trash", "info", `${path.basename(projectRoot)}.trashinfo`)));
});

test("create delete is destructive, so the Assistant always asks first", async () => {
  const { effectOf, targetOf } = await import("../src/server/ai/commands/effects.js");
  assert.equal(effectOf("create delete", { project: "widget-clock-test" }), "destructive");
  assert.equal(targetOf("create delete", { project: "widget-clock-test" }), "creation:widget-clock-test");
  const source = await (await import("node:fs/promises")).readFile(new URL("../src/server/rpc/CreationRpc.js", import.meta.url), "utf8");
  assert.match(source, /risk: "destructive"[^\n]*\n[^@]*async deleteProject\(/u, "the RPC declares risk destructive");
});

test("starting a creation keeps the person's active project (the Assistant's tasks stay there)", async () => {
  const { store, started } = await setup();
  assert.equal(started.ok, true);
  const index = await store.listWorkspaces();
  assert.equal(index.activeProject ?? index.active ?? index.activeProjectId, "default");
});

// SHOWCASE-bugs (2026-12-09): uninstallApp answered NOT_FOUND (nothing installed) and deleteProject still refused
// INSTALLED from the deploy record. An app is installed when its package is; uninstalling clears the record.
test("an app whose package is gone is not INSTALLED, and uninstallApp clears its deploy record", async () => {
  const { svc } = await setup();
  const app = await svc.create({ kind: "app", id: "local.me.Subs", name: "Subs", request: "a subscriptions app" });
  assert.equal(app.ok, true, JSON.stringify(app));
  const dir = svc.stateDir("app", "local.me.Subs");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ kind: "app", id: "local.me.Subs", project: app.project, current: 1, previous: -1, versions: [1] }));
  // A package on disk with that record: installed, refused.
  svc._packages = { mounts: () => null, gate: () => null };
  const { appsRoot } = await import("../src/server/creations/AppPackages.js");
  const pkg = path.join(appsRoot(svc.dataHome()), "local.me.Subs");
  await mkdir(path.join(pkg, "versions", "1"), { recursive: true });
  await writeFile(path.join(pkg, "state.json"), JSON.stringify({ current: 1, versions: [1] }));
  await writeFile(path.join(pkg, "versions", "1", "app.json"), JSON.stringify({ id: "local.me.Subs", name: "Subs", kind: "web", url: "https://example.org", version: "1.0.0" }));
  assert.equal((await svc.deleteProject({ project: app.project })).code, "INSTALLED");
  // The list says so too, also of a copy from the store, which has no deploy record: the window asks by it.
  const { mergeCreations } = await import("../src/server/creations/StoreCreationState.js");
  const listed = async () => mergeCreations((await svc.list()).creations).find((item) => item.project === app.project).installed;
  assert.equal(await listed(), true);
  const record = await readFile(path.join(dir, "state.json"), "utf8");
  await rm(path.join(dir, "state.json"));
  assert.equal(await listed(), true, "from the store");
  assert.equal((await svc.deleteProject({ project: app.project })).code, "INSTALLED");
  await writeFile(path.join(dir, "state.json"), record);
  // Uninstalled: the record says not installed, and delete goes ahead without keepInstalled.
  const removed = await svc.uninstallApp({ appId: "local.me.Subs", keepData: false });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal((await svc.readState("app", "local.me.Subs")).current, -1);
  const deleted = await svc.deleteProject({ project: app.project });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.installedKept, null);
});

test("a deploy record without its package (removed elsewhere) does not block delete", async () => {
  const { svc } = await setup();
  const app = await svc.create({ kind: "app", id: "local.me.Gone", name: "Gone", request: "an app" });
  const dir = svc.stateDir("app", "local.me.Gone");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ kind: "app", id: "local.me.Gone", project: app.project, current: 2, previous: 1, versions: [1, 2] }));
  const deleted = await svc.deleteProject({ project: app.project });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
});
