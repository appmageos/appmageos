import { existsSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readdir, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ProjectWorkspaceStore, ProjectStoreError } from "../src/server/projects/ProjectWorkspaceStore.js";
import { parseMarkdownRecord, serializeMarkdownRecord } from "../src/server/projects/ProjectMarkdown.js";
import { TaskFrontmatterSchema } from "../src/server/projects/ProjectSchemas.js";

const runFile = promisify(execFile);

// These read this repository's own task list, which isn't in the public source.
const OWN_TASKS = { skip: !existsSync(fileURLToPath(new URL("../../../../../project/tasks", import.meta.url))) };

test("Projects ignores relative XDG roots and rejects relative explicit storage overrides", () => {
  const previousData = process.env.XDG_DATA_HOME;
  const previousRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_DATA_HOME = "relative-data";
  process.env.XDG_RUNTIME_DIR = "relative-runtime";
  try {
    const home = path.join(os.tmpdir(), "appmage-xdg-home");
    const store = new ProjectWorkspaceStore({ home });
    assert.equal(store.dataRoot, path.join(home, ".local", "share", "appmage", "projects"));
    assert.equal(store.runtimeRoot, path.join(store.dataRoot, ".runtime", "appmage", "projects"));
    assert.throws(() => new ProjectWorkspaceStore({ home, dataRoot: "relative" }), { code: "INVALID_STORAGE_ROOT" });
  } finally {
    if (previousData === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previousData;
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previousRuntime;
  }
});

async function fixture(options = {}) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "appmage-projects-test-"));
  const store = new ProjectWorkspaceStore({
    dataRoot: path.join(temporaryRoot, "data"),
    runtimeRoot: path.join(temporaryRoot, "run"),
    lockTimeoutMs: 500,
    ...options
  });
  await store.createManagedProject({ id: "sample", title: "Sample" });
  return { store, temporaryRoot };
}

test("Markdown records preserve body and unknown extension metadata", () => {
  const content = `---\nid: TASK-1\ntitle: Example\nstatus: backlog\ncreated: 2026-09-13\nx-agent-note: retained\n---\nBody text\n`;
  const parsed = parseMarkdownRecord(content, TaskFrontmatterSchema);
  assert.equal(parsed.metadata["x-agent-note"], "retained");
  assert.equal(parsed.body, "Body text\n");
  const reparsed = parseMarkdownRecord(
    serializeMarkdownRecord(parsed.metadata, parsed.body, TaskFrontmatterSchema),
    TaskFrontmatterSchema
  );
  assert.deepEqual(reparsed.metadata, parsed.metadata);
  assert.equal(reparsed.body, parsed.body);
});

test("task create, list, guarded update, move, search, and doctor share one store", async () => {
  const { store } = await fixture();
  const created = await store.createTask("sample", {
    id: "TASK-1",
    title: "Build a durable core",
    status: "backlog",
    body: "Atomic Markdown storage.\n",
    "x-extension": { preserved: true }
  });
  assert.match(created.revision, /^sha256:[a-f0-9]{64}$/u);
  assert.equal((await store.listTasks("sample")).length, 1);

  const moved = await store.moveTask("sample", "TASK-1", "in-progress", { ifMatch: created.revision });
  assert.equal(moved.metadata.status, "in-progress");
  assert.deepEqual(moved.metadata["x-extension"], { preserved: true });
  assert.equal((await store.searchTasks("sample", "atomic"))[0].metadata.id, "TASK-1");
  assert.deepEqual(await store.doctor("sample"), {
    ok: true,
    projectRoot: path.dirname(path.dirname(path.dirname(moved.path))),
    findings: []
  });
});

test("workspace index tracks managed and registered repositories", OWN_TASKS, async () => {
  const { store } = await fixture();
  const testDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(testDirectory, "../../../../../");
  const registration = await store.registerWorkspace({
    id: "appmageos-source",
    title: "AppMageOS Source",
    root: repositoryRoot
  });
  assert.equal(registration.kind, "registered");
  assert.equal(registration.projectRoot, path.join(repositoryRoot, "project"));
  const workspaces = await store.listWorkspaces();
  assert.equal(workspaces.activeProject, "appmageos-source");
  assert.deepEqual(workspaces.projects.map(project => project.id), ["appmageos-source", "sample"]);
  assert.ok((await store.listTasks("appmageos-source")).length > 200);
});

test("a registered workspace can initialize a completely clean user Projects root", OWN_TASKS, async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "projects-register-first-test-"));
  const dataRoot = path.join(temporaryRoot, "missing", "projects");
  const testDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(testDirectory, "../../../../../");
  const store = new ProjectWorkspaceStore({ dataRoot, runtimeRoot: path.join(temporaryRoot, "run") });

  const registration = await store.registerWorkspace({
    id: "source-first",
    title: "Source First",
    root: repositoryRoot
  });

  assert.equal(registration.id, "source-first");
  assert.equal((await store.listWorkspaces()).activeProject, "source-first");
  await access(path.join(dataRoot, "index.yaml"));
});

test("documents, milestones, and workflows share revisions and dry-run semantics", async () => {
  const { store } = await fixture();
  const document = await store.createDocument("sample", {
    id: "architecture/overview",
    title: "Architecture",
    body: "A searchable decision.\n",
    "x-owner": "agent"
  });
  assert.equal((await store.searchDocuments("sample", "searchable"))[0].metadata.id, "architecture/overview");
  const updatedDocument = await store.updateDocument(
    "sample", "architecture/overview", { body: "A revised decision.\n" }, { ifMatch: document.revision }
  );
  assert.notEqual(updatedDocument.revision, document.revision);
  assert.equal(updatedDocument.metadata["x-owner"], "agent");
  assert.equal((await store.readDocument("sample", "architecture/overview")).metadata.id, "architecture/overview");

  const milestone = await store.createMilestone("sample", { id: "MS-1", title: "Milestone", status: "active" });
  assert.equal((await store.readMilestone("sample", "MS-1")).revision, milestone.revision);

  const workflow = await store.createWorkflow("sample", { id: "release", title: "Release", triggers: ["ship"] });
  const preview = await store.updateWorkflow("sample", "release", { title: "Release safely" }, { ifMatch: workflow.revision, dryRun: true });
  assert.equal(preview.metadata.title, "Release safely");
  assert.equal((await store.readWorkflow("sample", "release")).metadata.title, "Release");
  const activity = await store.listActivity("sample");
  assert.deepEqual(activity.map(record => record.operation).sort(), [
    "document.create", "document.update", "milestone.create", "workflow.create"
  ]);
});

test("procedures are canonical non-executable records while legacy workflows remain isolated", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-procedure-test-"));
  const store = new ProjectWorkspaceStore({ dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") });
  await store.createManagedProject({ id: "sample", title: "Sample" });
  const procedure = await store.createProcedure("sample", { id: "client-review", title: "Review client work", body: "Follow the review checklist.\n" });
  assert.equal(procedure.type, "procedure");
  assert.match(procedure.path, /procedures\/client-review\.md$/u);
  const updated = await store.updateProcedure("sample", "client-review", { title: "Review client delivery" }, { ifMatch: procedure.revision });
  assert.equal(updated.metadata.title, "Review client delivery");
  assert.equal((await store.listProcedures("sample")).length, 1);
  assert.equal((await store.listWorkflows("sample")).length, 0);
});

test("default project, artifacts, and external folder associations provide durable context without moving data", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-default-test-"));
  const external = path.join(root, "existing-assets");
  await mkdir(external);
  await writeFile(path.join(external, "keep.txt"), "kept\n");
  const store = new ProjectWorkspaceStore({ dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") });
  const created = await store.ensureDefaultProject();
  assert.equal(created.id, "default");
  assert.equal((await store.listWorkspaces()).activeProject, "default");
  await access(path.join(created.projectRoot, "artifacts"));
  await access(path.join(created.projectRoot, "procedures"));
  await access(path.join(created.projectRoot, "automation"));
  const instructions = await readFile(path.join(created.projectRoot, "AGENTS.md"), "utf8");
  assert.match(instructions, /Projects workspace `default`/);
  assert.match(instructions, /os-cfg create context --project default/);
  assert.match(instructions, /Read and edit user-owned source, assets, artifacts, tasks, and docs directly/u);
  assert.match(instructions, /os-cfg projects doctor default --json/u);
  await writeFile(path.join(created.projectRoot, "docs", "direct-note.md"), "---\nid: direct-note\ntitle: Directly edited\n---\nUser-owned note.\n");
  assert.equal((await store.listDocuments("default")).find(item => item.metadata.id === "direct-note").metadata.title, "Directly edited");
  const directTask = await store.createTask("default", { id: "TASK-DIRECT", title: "Initial title", status: "backlog" });
  await writeFile(directTask.path, "---\nid: TASK-DIRECT\ntitle: Changed directly\nstatus: backlog\n---\nUser-owned task.\n");
  assert.equal((await store.readTask("default", "TASK-DIRECT")).metadata.title, "Changed directly");
  assert.equal((await store.doctor("default")).ok, true);
  await unlink(path.join(created.projectRoot, "AGENTS.md"));
  await store.ensureDefaultProject();
  assert.match(await readFile(path.join(created.projectRoot, "AGENTS.md"), "utf8"), /Projects workspace `default`/);
  await writeFile(path.join(created.projectRoot, "AGENTS.md"), "# User instructions\n");
  await store.ensureDefaultProject();
  assert.equal(await readFile(path.join(created.projectRoot, "AGENTS.md"), "utf8"), "# User instructions\n");

  const folder = await store.associateFolder("default", { id: "assets", label: "Existing assets", path: external, access: "read-only", purpose: "Input art" });
  assert.equal(folder.path, await realpath(external));
  assert.equal((await store.listAssociatedFolders("default"))[0].access, "read-only");
  const folderReference = await store.resolveReference("default", "folder:assets/keep.txt");
  assert.equal(folderReference.status, "resolved");
  assert.equal(folderReference.target.kind, "file");
  await store.createManagedProject({ id: "racing-game", title: "Racing Game" });
  assert.match(await readFile(path.join(root, "data", "racing-game", "AGENTS.md"), "utf8"), /Projects workspace `racing-game`/);
  await store.createTask("racing-game", { id: "TASK-1", title: "Build driving prototype", status: "in-progress" });
  await writeFile(path.join(root, "data", "racing-game", "artifacts", "preview.txt"), "preview\n");
  assert.equal((await store.resolveReference("default", "project:racing-game/task/TASK-1")).status, "resolved");
  assert.equal((await store.resolveReference("default", "project:racing-game/artifact/preview.txt")).target.size, 8);
  assert.equal((await store.resolveReference("default", "project:racing-game/artifact/missing.txt")).status, "unavailable");
  await assert.rejects(store.resolveReference("default", "folder:assets/../keep.txt"));
  await assert.rejects(store.associateFolder("default", { id: "assets", path: external }), error => error.code === "ALREADY_EXISTS");
  await store.removeAssociatedFolder("default", "assets");
  assert.equal((await store.listAssociatedFolders("default")).length, 0);
  assert.equal(await readFile(path.join(external, "keep.txt"), "utf8"), "kept\n");
});

test("existing registered default workspace is never seeded with agent instructions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "projects-registered-default-test-"));
  const repository = path.join(root, "repository");
  await mkdir(path.join(repository, "tasks"), { recursive: true });
  const store = new ProjectWorkspaceStore({ dataRoot: path.join(root, "data"), runtimeRoot: path.join(root, "run") });
  await store.registerWorkspace({ id: "default", title: "User repository", root: repository });
  const existing = await store.ensureDefaultProject();
  assert.equal(existing.kind, "registered");
  await assert.rejects(access(path.join(repository, "AGENTS.md")), { code: "ENOENT" });
});

test("registered repository documents and workflows remain readable as legacy records", OWN_TASKS, async () => {
  const { store } = await fixture();
  const testDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(testDirectory, "../../../../../");
  await store.registerWorkspace({ id: "source", title: "Source", root: repositoryRoot });
  const documents = await store.listDocuments("source");
  const workflows = await store.listWorkflows("source");
  assert.ok(documents.length > 300);
  assert.ok(workflows.some(workflow => workflow.metadata.id === "release"));
  assert.ok(workflows.some(workflow => workflow.legacy));
  assert.equal((await store.listMilestones("source"))[0].metadata.status, "open");

  // The repository's own docs all carry valid frontmatter now (check-docs
  // enforces it), so prove the legacy path on a document that has none.
  const legacyRoot = await mkdtemp(path.join(os.tmpdir(), "projects-legacy-docs-test-"));
  await mkdir(path.join(legacyRoot, "tasks"), { recursive: true });
  await mkdir(path.join(legacyRoot, "docs"), { recursive: true });
  await writeFile(path.join(legacyRoot, "docs", "old-note.md"), "# Old note\n\nWritten before frontmatter existed.\n");
  await store.registerWorkspace({ id: "legacy", title: "Legacy", root: legacyRoot });
  const [legacyDocument] = await store.listDocuments("legacy");
  assert.equal(legacyDocument.legacy, true);
  assert.equal(legacyDocument.metadata.title, "Old note");
  assert.match(legacyDocument.body, /Written before frontmatter existed/);
});

test("stale writers fail with the current revision and cannot overwrite", async () => {
  const { store } = await fixture();
  const created = await store.createTask("sample", { id: "TASK-2", title: "Initial", status: "backlog" });
  const updated = await store.updateTask("sample", "TASK-2", { title: "Winner" }, { ifMatch: created.revision });
  await assert.rejects(
    store.updateTask("sample", "TASK-2", { title: "Stale" }, { ifMatch: created.revision }),
    error => error instanceof ProjectStoreError
      && error.code === "REVISION_CONFLICT"
      && error.details.currentRevision === updated.revision
  );
  assert.equal((await store.readTask("sample", "TASK-2")).metadata.title, "Winner");
});

test("separate processes serialize writes and cannot silently lose an update", async () => {
  const { store, temporaryRoot } = await fixture();
  const created = await store.createTask("sample", { id: "TASK-RACE", title: "Initial", status: "backlog" });
  const testDirectory = path.dirname(fileURLToPath(import.meta.url));
  const child = path.join(testDirectory, "fixtures", "project-store-update-child.mjs");
  const common = [path.join(temporaryRoot, "data"), path.join(temporaryRoot, "run"), "sample", "TASK-RACE", created.revision];
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const attempts = await Promise.allSettled([
    runFile("bun", [child, ...common, "Writer one"], { env: childEnv }),
    runFile("bun", [child, ...common, "Writer two"], { env: childEnv })
  ]);
  const results = attempts.map(attempt => {
    const stdout = attempt.status === "fulfilled" ? attempt.value.stdout : attempt.reason.stdout;
    assert.ok(stdout?.trim(), attempt.status === "rejected" ? attempt.reason.stderr || attempt.reason.message : "child returned no result");
    return JSON.parse(stdout.trim());
  });
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.deepEqual(results.filter(result => !result.ok).map(result => result.code), ["REVISION_CONFLICT"]);
  const final = await store.readTask("sample", "TASK-RACE");
  assert.equal(final.metadata.title, results.find(result => result.ok).title);
});

test("idempotency keys safely replay identical mutations and reject reuse", async () => {
  const { store } = await fixture();
  const options = { idempotencyKey: "agent-request-0001", actor: "test-agent" };
  const created = await store.createTask("sample", { id: "TASK-IDEMP", title: "Once", status: "backlog" }, options);
  const replayed = await store.createTask("sample", { id: "TASK-IDEMP", title: "Once", status: "backlog" }, options);
  assert.equal(replayed.revision, created.revision);
  assert.equal(replayed.idempotentReplay, true);
  assert.equal((await store.listActivity("sample")).filter(record => record.operation === "task.create").length, 1);
  await assert.rejects(
    store.createTask("sample", { id: "TASK-OTHER", title: "Different", status: "backlog" }, options),
    error => error.code === "IDEMPOTENCY_CONFLICT"
  );
});

test("pending idempotency journals recover a mutation after an abrupt response failure", async () => {
  let injected = false;
  const { store } = await fixture({
    failureInjector: async ({ phase }) => {
      if (!injected && phase === "after-mutation-before-idempotency-complete") {
        injected = true;
        throw Object.assign(new Error("simulated process interruption"), { code: "SIMULATED_CRASH" });
      }
    }
  });
  const input = { id: "TASK-RECOVER", title: "Recover exactly once", status: "backlog", body: "Durable body\n" };
  const options = { idempotencyKey: "agent-request-crash-window" };
  await assert.rejects(store.createTask("sample", input, options), error => error.code === "SIMULATED_CRASH");
  const recovered = await store.createTask("sample", input, options);
  assert.equal(recovered.idempotentReplay, true);
  assert.equal(recovered.recoveredFromPending, true);
  assert.equal((await store.listTasks("sample")).filter(task => task.metadata.id === input.id).length, 1);
});

test("dry-run validates changes without touching disk", async () => {
  const { store } = await fixture();
  const created = await store.createTask("sample", { id: "TASK-3", title: "Before", status: "backlog" });
  const preview = await store.updateTask("sample", "TASK-3", { title: "After" }, { ifMatch: created.revision, dryRun: true });
  assert.equal(preview.metadata.title, "After");
  assert.equal((await store.readTask("sample", "TASK-3")).metadata.title, "Before");
});

test("task claims are exclusive, dependencies are acyclic, and archives are non-destructive", async () => {
  const { store } = await fixture();
  await store.createTask("sample", { id: "TASK-A", title: "Foundation", status: "backlog" });
  await store.createTask("sample", { id: "TASK-B", title: "Consumer", status: "backlog", dependencies: ["TASK-A"] });
  const claimed = await store.claimTask("sample", "TASK-B", "agent-one");
  assert.deepEqual(claimed.metadata.assignees, ["agent-one"]);
  await assert.rejects(
    store.claimTask("sample", "TASK-B", "agent-two"),
    error => error.code === "TASK_ALREADY_CLAIMED"
  );
  await assert.rejects(
    store.updateTask("sample", "TASK-A", { dependencies: ["TASK-B"] }),
    error => error.code === "TASK_DEPENDENCY_CYCLE"
  );
  await assert.rejects(
    store.updateTask("sample", "TASK-B", { dependencies: ["TASK-MISSING"] }),
    error => error.code === "TASK_DEPENDENCY_NOT_FOUND"
  );
  await assert.rejects(
    store.releaseTask("sample", "TASK-B", "agent-two"),
    error => error.code === "TASK_CLAIM_MISMATCH"
  );
  const released = await store.releaseTask("sample", "TASK-B", "agent-one");
  assert.deepEqual(released.metadata.assignees, []);
  const archived = await store.archiveTask("sample", "TASK-B");
  assert.equal(archived.metadata.archived, true);
  assert.deepEqual((await store.listTasks("sample")).map(task => task.metadata.id), ["TASK-A"]);
  assert.deepEqual((await store.listTasks("sample", { includeArchived: true })).map(task => task.metadata.id), ["TASK-A", "TASK-B"]);
  assert.equal((await store.readTask("sample", "TASK-B")).metadata.archived, true);
});

test("task comments are append-only, idempotent, and size bounded", async () => {
  const { store } = await fixture({ maxFileBytes: 2048 });
  await store.createTask("sample", { id: "TASK-C", title: "Discuss", status: "backlog" });
  const input = { id: "COMMENT-1", author: "human", body: "A durable decision.\n" };
  const created = await store.addTaskComment("sample", "TASK-C", input, { idempotencyKey: "comment-request-0001" });
  const replay = await store.addTaskComment("sample", "TASK-C", input, { idempotencyKey: "comment-request-0001" });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.revision, created.revision);
  assert.equal((await store.listTaskComments("sample", "TASK-C")).length, 1);
  assert.equal((await store.readTaskComment("sample", "TASK-C", "COMMENT-1")).body, input.body);
  await assert.rejects(
    store.addTaskComment("sample", "TASK-C", { id: "COMMENT-2", author: "human", body: "x".repeat(3000) }),
    error => error.code === "FILE_TOO_LARGE"
  );
  await assert.rejects(
    store.updateTask("sample", "TASK-C", { body: "x".repeat(3000) }),
    error => error.code === "FILE_TOO_LARGE"
  );
});

test("attachments are canonical, bounded, digest verified, and idempotently removable", async () => {
  const { store } = await fixture({ maxAttachmentBytes: 64 });
  const contentBase64 = Buffer.from("attachment payload").toString("base64");
  const input = { id: "ATT-1", filename: "evidence.txt", mediaType: "text/plain", contentBase64, author: "agent" };
  const added = await store.addAttachment("sample", input, { idempotencyKey: "attachment-add-0001" });
  assert.match(added.metadata.digest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal((await store.readAttachment("sample", "ATT-1", { includeContent: true })).contentBase64, contentBase64);
  assert.equal((await store.listAttachments("sample")).length, 1);
  const replay = await store.addAttachment("sample", input, { idempotencyKey: "attachment-add-0001" });
  assert.equal(replay.idempotentReplay, true);
  await assert.rejects(
    store.addAttachment("sample", { ...input, id: "ATT-BAD", digest: `sha256:${"0".repeat(64)}` }),
    error => error.code === "DIGEST_MISMATCH"
  );
  await assert.rejects(
    store.addAttachment("sample", { ...input, id: "ATT-B64", contentBase64: "not-base64" }),
    error => error.code === "INVALID_BASE64"
  );
  await assert.rejects(
    store.addAttachment("sample", { ...input, id: "ATT-BIG", contentBase64: Buffer.alloc(65).toString("base64") }),
    error => error.code === "ATTACHMENT_TOO_LARGE"
  );
  await writeFile(added.path, "tampered", "utf8");
  await assert.rejects(store.readAttachment("sample", "ATT-1"), error => error.code === "DIGEST_MISMATCH");

  const removable = await store.addAttachment("sample", { ...input, id: "ATT-2" });
  const removed = await store.removeAttachment("sample", "ATT-2", { idempotencyKey: "attachment-remove-0002" });
  assert.equal(removed.removed, true);
  const removedReplay = await store.removeAttachment("sample", "ATT-2", { idempotencyKey: "attachment-remove-0002" });
  assert.equal(removedReplay.idempotentReplay, true);
  await assert.rejects(store.readAttachment("sample", "ATT-2"), error => error.code === "NOT_FOUND");
  assert.ok(removable.path.endsWith("evidence.txt"));
});

test("escaped task symlinks and traversal identifiers fail closed", async () => {
  const { store, temporaryRoot } = await fixture();
  const outside = path.join(temporaryRoot, "outside.md");
  await writeFile(outside, "secret", "utf8");
  const tasksDir = path.join(temporaryRoot, "data", "sample", "tasks", "backlog");
  await symlink(outside, path.join(tasksDir, "TASK-ESCAPE.md"));

  await assert.rejects(store.readTask("sample", "TASK-ESCAPE"), error => error.code === "PATH_OUTSIDE_PROJECT");
  await assert.rejects(store.readTask("../outside", "TASK-1"), error => error.code === "INVALID_ARGUMENT");
});

test("doctor reports malformed files and status-directory disagreement", async () => {
  const { store, temporaryRoot } = await fixture();
  const tasksDir = path.join(temporaryRoot, "data", "sample", "tasks", "backlog");
  await writeFile(path.join(tasksDir, "broken.md"), "not frontmatter", "utf8");
  await writeFile(path.join(tasksDir, "TASK-4.md"), "---\nid: TASK-4\ntitle: Wrong lane\nstatus: done\n---\n", "utf8");
  const result = await store.doctor("sample");
  assert.equal(result.ok, false);
  assert.ok(result.findings.some(finding => finding.code === "INVALID_PROJECT_FILE"));
  assert.ok(result.findings.some(finding => finding.code === "TASK_STATUS_PATH_MISMATCH"));
});

test("workspace watcher reports bounded relative external-editor changes", async () => {
  const { store, temporaryRoot } = await fixture();
  let resolveEvent;
  const eventPromise = new Promise(resolve => { resolveEvent = resolve; });
  const subscription = await store.watchWorkspace("sample", event => {
    if (event.path === "docs/external.md" && event.event === "add") resolveEvent(event);
  }, { stabilityThresholdMs: 25 });
  try {
    await writeFile(
      path.join(temporaryRoot, "data", "sample", "docs", "external.md"),
      "---\nid: external\ntitle: External edit\n---\nbody\n",
      "utf8"
    );
    const event = await Promise.race([
      eventPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("watch event timeout")), 3000))
    ]);
    assert.equal(event.projectId, "sample");
    assert.equal(event.sequence, 1);
    assert.ok(!path.isAbsolute(event.path));
  } finally {
    await subscription.close();
  }
});

// The task corpus lives only in the private development repository; a public checkout skips this.
const taskCorpusRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../project/tasks");
test("all existing AppMageOS task files remain readable", { skip: !existsSync(taskCorpusRoot) && "no project/tasks in this checkout" }, async () => {
  const tasksRoot = taskCorpusRoot;
  const files = (await readdir(tasksRoot, { recursive: true })).filter(file => file.endsWith(".md"));
  assert.ok(files.length > 200, "expected the real AppMageOS task corpus");
  for (const relativePath of files) {
    const content = await readFile(path.join(tasksRoot, relativePath), "utf8");
    assert.doesNotThrow(
      () => parseMarkdownRecord(content, TaskFrontmatterSchema, relativePath),
      `legacy task must remain compatible: ${relativePath}`
    );
  }
});

test("a task or document made from a title alone gets a unique id and the everyday lane words work", async () => {
  const { store } = await fixture();
  const first = await store.createTask("sample", { title: "Call the plumber" });
  const second = await store.createTask("sample", { title: "Call the plumber", status: "to do" });
  assert.equal(first.metadata.id, "call-the-plumber");
  assert.equal(second.metadata.id, "call-the-plumber-2");
  assert.equal(first.metadata.status, "backlog");
  assert.equal(second.metadata.status, "backlog");
  assert.equal((await store.moveTask("sample", first.metadata.id, "finished")).metadata.status, "done");
  assert.equal((await store.moveTask("sample", second.metadata.id, "doing")).metadata.status, "in-progress");
  await assert.rejects(store.moveTask("sample", first.metadata.id, "someday"), /Use one of: backlog, in-progress, done/u);
  const doc = await store.createDocument("sample", { title: "Kitchen plan", body: "# Kitchen\n" });
  const again = await store.createDocument("sample", { title: "Kitchen plan", body: "# Kitchen v2\n" });
  assert.equal(doc.metadata.id, "kitchen-plan");
  assert.equal(again.metadata.id, "kitchen-plan-2");
});
