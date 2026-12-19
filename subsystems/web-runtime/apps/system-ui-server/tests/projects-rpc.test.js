import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ProjectsRpc from "../src/server/rpc/ProjectsRpc.js.transpiled.mjs";
import ProjectWorkspaceService from "../src/server/services/ProjectWorkspaceService.js";

function rpcWith(service) {
  return new ProjectsRpc(null, {
    getService: async name => {
      assert.equal(name, "ProjectWorkspaceService");
      return service;
    }
  });
}

test("Projects runtime storage is bound to the per-UID session rather than an RPC-selected home", async () => {
  const unit = await readFile(new URL("../../user-session-server/systemd/user-session-server@.service", import.meta.url), "utf8");
  assert.match(unit, /^User=%i$/m);
  // The data folders come from the one resolver for this UID (appmage_user_dirs.py; the home for a
  // person since 0.3), never from a path an RPC picks: root writes the env file before every start.
  assert.match(unit, /^ExecStartPre=\+\/usr\/lib\/appmage\/appmage-user-dirs %i --env-file \/run\/appmage\/user-dirs\/%i\.env$/m);
  assert.match(unit, /^EnvironmentFile=-\/run\/appmage\/user-dirs\/%i\.env$/m);
  assert.doesNotMatch(unit, /^Environment=XDG_DATA_HOME=/m);
  assert.match(unit, /^Environment=XDG_RUNTIME_DIR=\/run\/user\/%i$/m);
  assert.match(unit, /^StateDirectoryMode=0700$/m);
  assert.match(unit, /^RuntimeDirectoryMode=0700$/m);
  assert.match(unit, /^UMask=0077$/m);

  const root = await mkdtemp(path.join(os.tmpdir(), "projects-user-isolation-test-"));
  const first = new ProjectWorkspaceService({}, { storage: { dataRoot: path.join(root, "user-a"), runtimeRoot: path.join(root, "run-a") } });
  const second = new ProjectWorkspaceService({}, { storage: { dataRoot: path.join(root, "user-b"), runtimeRoot: path.join(root, "run-b") } });
  try {
    await first.createManagedProject({ id: "same-id", title: "Private A" });
    await second.createManagedProject({ id: "same-id", title: "Private B" });
    assert.equal((await first.listWorkspaces()).projects.find(item => item.id === "same-id").title, "Private A");
    assert.equal((await second.listWorkspaces()).projects.find(item => item.id === "same-id").title, "Private B");
    await first.createTask("same-id", { id: "TASK-PRIVATE", title: "Only A", status: "backlog" });
    assert.deepEqual((await second.listTasks("same-id")).map(item => item.metadata.id), []);
  } finally {
    await Promise.all([first.destroy(), second.destroy()]);
  }
});

test("ProjectsRpc returns stable success envelopes", async () => {
  const rpc = rpcWith({
    capabilities: () => ({ tasks: { read: true } }),
    pageTasks: async (projectId, options) => ({ items: [{ projectId, options }], nextCursor: null })
  });
  const capabilities = await rpc.capabilities();
  assert.deepEqual(capabilities, {
    schemaVersion: 1,
    ok: true,
    operation: "projects.capabilities",
    data: { tasks: { read: true } },
    warnings: []
  });
  const listed = await rpc.taskList({ projectId: "demo", options: { status: "backlog" } });
  assert.equal(listed.data.items[0].projectId, "demo");
});

test("ProjectsRpc preserves typed domain failures without leaking stacks", async () => {
  const error = Object.assign(new Error("Task changed"), {
    code: "REVISION_CONFLICT",
    details: { currentRevision: "sha256:current" }
  });
  const rpc = rpcWith({ updateTask: async () => { throw error; } });
  const result = await rpc.taskUpdate({ projectId: "demo", taskId: "TASK-1", patch: {}, options: {} });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "REVISION_CONFLICT");
  assert.deepEqual(result.error.details, { currentRevision: "sha256:current" });
  assert.equal(Object.hasOwn(result.error, "stack"), false);
});

test("ProjectsRpc exposes procedures as the canonical non-executable guidance type", async () => {
  const rpc = rpcWith({
    pageProcedures: async projectId => ({ items: [{ metadata: { id: "review" }, projectId }], nextCursor: null }),
    createProcedure: async (projectId, input) => ({ type: "procedure", projectId, metadata: input })
  });
  const listed = await rpc.procedureList({ projectId: "demo" });
  assert.equal(listed.operation, "projects.procedure.list");
  assert.equal(listed.data.items[0].metadata.id, "review");
  const created = await rpc.procedureCreate({ projectId: "demo", input: { id: "review", title: "Review" } });
  assert.equal(created.data.type, "procedure");
});

test("ProjectWorkspaceService publishes bounded filesystem changes and closes watchers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-service-test-"));
  const repository = path.join(root, "repo");
  for (const directory of ["tasks/backlog", "tasks/in-progress", "tasks/done"])
    await mkdir(path.join(repository, "project", directory), { recursive: true });
  const socketEvents = [];
  const localEvents = [];
  const appServer = {
    io: { emit: (name, payload) => socketEvents.push({ name, payload }) },
    eventManager: { emit: (name, payload) => localEvents.push({ name, payload }) }
  };
  const service = new ProjectWorkspaceService(appServer, {
    storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") }
  });
  await service.store.registerWorkspace({ id: "source", root: repository });
  await service.initialize();
  await writeFile(path.join(repository, "project", "tasks", "backlog", "TASK-001-test.md"), "---\nid: TASK-001\ntitle: Test\nstatus: backlog\n---\n");
  const deadline = Date.now() + 2000;
  while (socketEvents.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(socketEvents[0]?.name, "projects:changed");
  assert.equal(localEvents[0]?.name, "projects:changed");
  assert.equal(socketEvents[0]?.payload.projectId, "source");
  assert.equal(socketEvents[0]?.payload.path, "tasks/backlog/TASK-001-test.md");
  assert.equal(path.isAbsolute(socketEvents[0]?.payload.path), false);
  await service.destroy();
  assert.equal(service.workspaceWatchers.size, 0);
});

test("system and user documents share one API while system mutation fails closed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-doc-source-test-"));
  const docsRoot = path.join(root, "system-docs");
  await mkdir(docsRoot, { recursive: true });
  await writeFile(path.join(docsRoot, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    version: "0.2.0",
    topics: [{ id: "agent.home", path: "README.md", route: "Start here" }]
  }));
  await writeFile(path.join(docsRoot, "README.md"), "---\ntitle: Agent Home\ndescription: Start here\nversion: 0.2.0\n---\nSystem guidance.\n");
  const service = new ProjectWorkspaceService({}, {
    storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") },
    systemDocuments: { root: docsRoot }
  });
  await service.createManagedProject({ id: "sample", title: "Sample" });
  try {
    const user = await service.createDocument("sample", { id: "notes", title: "Notes", body: "User note.\n" });
    assert.equal(user.metadata.id, "user:notes");
    // No id: named from the title (the Assistant's "start a project document called Gift list").
    const titled = await service.createDocument("sample", { title: "Gift list", body: "Ideas.\n" });
    assert.match(titled.metadata.id, /^user:gift/u);
    const listed = await service.listDocuments("sample");
    assert.deepEqual(listed.map(document => document.metadata.id).filter(id => !id.startsWith("user:gift")), ["system:agent.home", "user:notes"]);
    assert.equal((await service.readDocument("sample", "system:agent.home")).readOnly, true);
    assert.equal((await service.readDocument("sample", "user:notes")).readOnly, false);
    assert.deepEqual((await service.searchDocuments("sample", "guidance")).map(document => document.source), ["system"]);
    await assert.rejects(
      service.updateDocument("sample", "system:agent.home", { body: "mutated" }),
      error => error.code === "READ_ONLY_SOURCE"
    );
    await assert.rejects(
      service.createDocument("sample", { id: "system:new", title: "No" }),
      error => error.code === "READ_ONLY_SOURCE"
    );
  } finally {
    await service.destroy();
  }
});

test("Projects list pagination is bounded, stable, and collection scoped", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-page-test-"));
  const service = new ProjectWorkspaceService({}, {
    storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") }
  });
  await service.createManagedProject({ id: "sample", title: "Sample" });
  try {
    for (const id of ["TASK-C", "TASK-A", "TASK-B"]) {
      await service.createTask("sample", { id, title: id, status: "backlog" });
    }
    const first = await service.pageTasks("sample", { limit: 2 });
    assert.deepEqual(first.items.map(item => item.metadata.id), ["TASK-A", "TASK-B"]);
    assert.equal(typeof first.nextCursor, "string");
    const second = await service.pageTasks("sample", { limit: 2, cursor: first.nextCursor });
    assert.deepEqual(second.items.map(item => item.metadata.id), ["TASK-C"]);
    assert.equal(second.nextCursor, null);
    await assert.rejects(
      service.pageMilestones("sample", { cursor: first.nextCursor }),
      error => error.code === "INVALID_CURSOR"
    );
  } finally {
    await service.destroy();
  }
});

test("Projects publishes machine-readable JSON Schema and active context", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-schema-test-"));
  const service = new ProjectWorkspaceService({}, {
    storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") }
  });
  await service.createManagedProject({ id: "sample", title: "Sample" });
  try {
    const catalog = service.schemas("task");
    assert.equal(catalog.dialect, "https://json-schema.org/draft/2020-12/schema");
    assert.ok(catalog.schemas.task.definitions.task.properties.id);
    assert.ok(service.schemas("procedure").schemas.procedure);
    assert.ok(service.schemas("associatedFolder").schemas.associatedFolder);
    assert.ok(service.schemas("projectReference").schemas.projectReference);
    const context = await service.context();
    assert.equal(context.activeProject, "sample");
    assert.equal(context.activeWorkspace.id, "sample");
  } finally {
    await service.destroy();
  }
});

test("Projects source inspection is manifest-scoped, bounded, and rejects symlink escape", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-source-test-"));
  const docsRoot = path.join(root, "system-docs");
  const sourceRoot = path.join(root, "source");
  const outside = path.join(root, "outside.txt");
  await mkdir(path.join(sourceRoot, "nested"), { recursive: true });
  await mkdir(docsRoot, { recursive: true });
  await writeFile(outside, "secret outside\n");
  await writeFile(path.join(sourceRoot, "nested", "example.js"), "first\nconst deterministicAction = true;\nthird\n");
  await symlink(outside, path.join(sourceRoot, "escape.js"));
  await writeFile(path.join(docsRoot, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    version: "0.2.0",
    sourceRoots: [{ id: "app", path: sourceRoot, description: "Test source" }],
    topics: [{ id: "agent.test", path: "README.md", route: "Test", sources: [{ root: "app", path: "nested/example.js", symbols: ["deterministicAction"] }] }]
  }));
  await writeFile(path.join(docsRoot, "README.md"), "---\ntitle: Test\ndescription: Test\nversion: 0.2.0\n---\nTest.\n");
  const service = new ProjectWorkspaceService({}, {
    storage: { dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") },
    systemDocuments: { root: docsRoot }
  });
  try {
    const sources = await service.listSources();
    assert.equal(sources[0].available, true);
    assert.equal((await service.locateSource("agent.test")).locations[0].available, true);
    const excerpt = await service.readSource("app", "nested/example.js", { startLine: 2, lineCount: 1 });
    assert.equal(excerpt.content, "const deterministicAction = true;");
    assert.equal(excerpt.startLine, 2);
    const result = await service.searchSources("deterministicAction", { root: "app", limit: 5 });
    assert.equal(result.matches[0].path, "nested/example.js");
    assert.equal(result.matches[0].line, 2);
    await assert.rejects(service.readSource("app", "escape.js"), error => error.code === "PATH_OUTSIDE_PROJECT");
    await assert.rejects(service.readSource("app", "../outside.txt"), error => error.code === "INVALID_ARGUMENT");
  } finally {
    await service.destroy();
  }
});
