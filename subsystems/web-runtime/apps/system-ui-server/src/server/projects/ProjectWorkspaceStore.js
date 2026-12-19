import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  access,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
  utimes
} from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { watch } from "chokidar";
import {
  Logger,
  withFileLock,
  writeAtomic
} from "../../../../user-session-server/src/runtime-kit/index.js";
import {
  PROJECT_SCHEMA_VERSION,
  ActivityRecordSchema,
  AttachmentMetadataSchema,
  DocumentFrontmatterSchema,
  MilestoneFrontmatterSchema,
  ProjectDescriptorSchema,
  ProjectReferenceSchema,
  ProcedureFrontmatterSchema,
  TASK_STATUSES,
  TaskFrontmatterSchema,
  TaskCommentFrontmatterSchema,
  WorkspaceIndexSchema,
  WorkspaceRegistrationSchema,
  WorkflowFrontmatterSchema
} from "./ProjectSchemas.js";
import {
  parseMarkdownRecord,
  revisionOf,
  serializeMarkdownRecord
} from "./ProjectMarkdown.js";
import { projectAgentInstructions } from "./ProjectAgentInstructions.js";

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const TASK_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u;
const WATCHED_PROJECT_DIRECTORIES = new Set(["tasks", "docs", "milestones", "procedures", "workflows", "automation", "artifacts", "attachments", "comments", "activity"]);
const ENTITY_CONFIG = Object.freeze({
  document: { directory: "docs", schema: DocumentFrontmatterSchema },
  milestone: { directory: "milestones", schema: MilestoneFrontmatterSchema },
  procedure: { directory: "procedures", schema: ProcedureFrontmatterSchema },
  workflow: { directory: "workflows", schema: WorkflowFrontmatterSchema }
});

export class ProjectStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ProjectStoreError";
    this.code = code;
    this.details = details;
  }
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const TASK_STATUS_WORDS = Object.freeze({
  todo: "backlog", "to-do": "backlog", open: "backlog", new: "backlog", planned: "backlog", pending: "backlog", later: "backlog",
  doing: "in-progress", started: "in-progress", active: "in-progress", "in-work": "in-progress", inprogress: "in-progress", working: "in-progress",
  complete: "done", completed: "done", finished: "done", closed: "done", resolved: "done"
});

function slugify(value) {
  return String(value || "item").toLocaleLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 160) || "item";
}

/** Oldest first by `created` (ISO time), then by id; a task without `created` sorts after dated ones. */
export function byCreated(a, b) {
  const ca = String(a?.metadata?.created || "\uffff"), cb = String(b?.metadata?.created || "\uffff");
  return ca < cb ? -1 : ca > cb ? 1 : String(a?.metadata?.id || "").localeCompare(String(b?.metadata?.id || ""));
}

export class ProjectWorkspaceStore {
  constructor(options = {}) {
    const home = options.home || os.homedir();
    if (!path.isAbsolute(home) || (options.dataRoot && !path.isAbsolute(options.dataRoot))
      || (options.runtimeRoot && !path.isAbsolute(options.runtimeRoot))) {
      throw new ProjectStoreError("INVALID_STORAGE_ROOT", "Projects home and explicit storage roots must be absolute paths");
    }
    const dataHome = path.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path.join(home, ".local", "share");
    this.dataRoot = path.resolve(options.dataRoot || path.join(
      dataHome,
      "appmage",
      "projects"
    ));
    const runtimeHome = path.isAbsolute(process.env.XDG_RUNTIME_DIR || "") ? process.env.XDG_RUNTIME_DIR : path.join(this.dataRoot, ".runtime");
    this.runtimeRoot = path.resolve(options.runtimeRoot || path.join(
      runtimeHome,
      "appmage",
      "projects"
    ));
    this.maxFileBytes = options.maxFileBytes || DEFAULT_MAX_FILE_BYTES;
    this.maxAttachmentBytes = options.maxAttachmentBytes || DEFAULT_MAX_ATTACHMENT_BYTES;
    this.lockTimeoutMs = options.lockTimeoutMs || DEFAULT_LOCK_TIMEOUT_MS;
    this.failureInjector = options.failureInjector || null;
    this.log = options.log || Logger.getLogger("project-workspace-store");
  }

  async createManagedProject(input, options = {}) {
    const descriptor = ProjectDescriptorSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      ...input,
      created: input.created || new Date().toISOString(),
      updated: input.updated || new Date().toISOString()
    });
    const projectRoot = this.#projectRoot(descriptor.id);
    return this.#withRepositoryLock(descriptor.id, async () => {
      try {
        await access(projectRoot);
        throw new ProjectStoreError("ALREADY_EXISTS", `Project ${descriptor.id} already exists`);
      } catch (error) {
        if (error instanceof ProjectStoreError) throw error;
        if (error.code !== "ENOENT") throw error;
      }
      for (const directory of [
        "tasks/backlog", "tasks/in-progress", "tasks/done", "docs",
        "milestones", "procedures", "workflows", "automation", "artifacts", "attachments", "comments", "activity"
      ]) {
        await mkdir(path.join(projectRoot, directory), { recursive: true, mode: 0o700 });
      }
      const content = `# ${descriptor.title}\n`;
      await writeAtomic(path.join(projectRoot, "project.yaml"), stringifyYaml(descriptor, { lineWidth: 0 }), { mode: 0o600 });
      await writeAtomic(path.join(projectRoot, "README.md"), content, { mode: 0o600 });
      await writeAtomic(path.join(projectRoot, "AGENTS.md"), projectAgentInstructions(descriptor), { mode: 0o600 });
      const registration = WorkspaceRegistrationSchema.parse({
        id: descriptor.id,
        title: descriptor.title,
        kind: "managed",
        root: projectRoot,
        projectRoot,
        created: descriptor.created,
        updated: descriptor.updated
      });
      await this.#upsertRegistration(registration, { activate: options.activate !== false });
      return registration;
    });
  }

  async ensureDefaultProject() {
    const index = await this.#readIndex();
    const existing = index.projects.find(project => project.id === "default");
    if (existing) {
      if (existing.kind === "managed") await this.#ensureManagedAgentInstructions(existing);
      if (!index.activeProject) await this.activateWorkspace(existing.id);
      return existing;
    }
    try {
      return await this.createManagedProject({
        id: "default",
        title: "Default Project",
        description: "Default workspace for durable user and agent work that does not yet need a dedicated project."
      }, { activate: !index.activeProject });
    } catch (error) {
      if (error.code !== "ALREADY_EXISTS") throw error;
      return (await this.#readIndex()).projects.find(project => project.id === "default");
    }
  }

  async #ensureManagedAgentInstructions(registration) {
    return this.#withRepositoryLock(registration.id, async () => {
      const projectRoot = await this.#verifiedProjectRoot(registration.id);
      const managedRoot = await realpath(this.#projectRoot(registration.id));
      if (projectRoot !== managedRoot) throw new ProjectStoreError("WORKSPACE_MOVED", "Managed project no longer resolves to its data root");
      const target = path.join(projectRoot, "AGENTS.md");
      const staged = path.join(projectRoot, `.AGENTS.md.seed.${randomUUID()}`);
      try {
        await writeAtomic(staged, projectAgentInstructions(registration), { mode: 0o600 });
        try { await link(staged, target); } catch (error) {
          if (error.code !== "EEXIST") throw error;
        }
      } finally {
        try { await unlink(staged); } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    });
  }

  async registerWorkspace(input, options = {}) {
    this.#assertIdentifier(input.id, "project ID");
    const repositoryRoot = await realpath(path.resolve(input.root));
    const repositoryInfo = await stat(repositoryRoot);
    if (!repositoryInfo.isDirectory()) throw new ProjectStoreError("INVALID_WORKSPACE", "Registered workspace root must be a directory");

    let projectRoot = repositoryRoot;
    try {
      const nestedProjectRoot = await realpath(path.join(repositoryRoot, "project"));
      if ((await stat(path.join(nestedProjectRoot, "tasks"))).isDirectory()) projectRoot = nestedProjectRoot;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      if (!(await stat(path.join(projectRoot, "tasks"))).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new ProjectStoreError("INVALID_WORKSPACE", "Registered workspace must contain tasks/ or project/tasks/");
    }

    const now = new Date().toISOString();
    const registration = WorkspaceRegistrationSchema.parse({
      id: input.id,
      title: input.title || input.id,
      kind: "registered",
      root: repositoryRoot,
      projectRoot,
      created: now,
      updated: now
    });
    if (options.dryRun) return registration;
    await this.#upsertRegistration(registration, { activate: options.activate !== false, replace: options.replace });
    return registration;
  }

  /**
   * Take a project out of the index (its files are not touched; the caller moves them away).
   * The default project stays. When it was the active one, the default becomes active.
   */
  async removeWorkspace(projectId) {
    this.#assertIdentifier(projectId, "project ID");
    if (projectId === "default") throw new ProjectStoreError("PROTECTED", "The default project can't be removed");
    return this.#withRepositoryLock("index", async () => {
      const index = await this.#readIndex();
      const registration = index.projects.find(project => project.id === projectId);
      if (!registration) throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} is not registered`);
      const projects = index.projects.filter(project => project.id !== projectId);
      const activeProject = index.activeProject === projectId
        ? (projects.some(project => project.id === "default") ? "default" : null)
        : index.activeProject;
      await this.#writeIndex(WorkspaceIndexSchema.parse({ ...index, activeProject, projects }));
      return registration;
    });
  }

  /**
   * Register again a managed project whose folder is back in the data root (restored from the
   * Trash after a delete). Its project.yaml must be valid; nothing is created.
   */
  async adoptManagedProject(projectId, options = {}) {
    const projectRoot = this.#projectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => {
      const descriptor = ProjectDescriptorSchema.parse(parseYaml(await this.#readBoundedFile(path.join(projectRoot, "project.yaml"))));
      if (descriptor.id !== projectId) throw new ProjectStoreError("INVALID_WORKSPACE", `The folder holds project ${descriptor.id}, not ${projectId}`);
      const registration = WorkspaceRegistrationSchema.parse({
        id: descriptor.id, title: descriptor.title, kind: "managed", root: projectRoot, projectRoot,
        created: descriptor.created, updated: new Date().toISOString()
      });
      await this.#upsertRegistration(registration, { activate: options.activate === true });
      return registration;
    });
  }

  async listWorkspaces() {
    const index = await this.#readIndex();
    return { activeProject: index.activeProject, projects: [...index.projects].sort((a, b) => a.id.localeCompare(b.id)) };
  }

  async watchWorkspace(projectId, onChange, options = {}) {
    if (typeof onChange !== "function") throw new ProjectStoreError("INVALID_ARGUMENT", "Workspace watcher requires an onChange callback");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const watcher = watch(projectRoot, {
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false,
      ignored: candidate => {
        const relative = path.relative(projectRoot, path.resolve(candidate));
        if (!relative) return false;
        return !WATCHED_PROJECT_DIRECTORIES.has(relative.split(path.sep)[0]);
      },
      awaitWriteFinish: {
        stabilityThreshold: Math.min(Math.max(Number(options.stabilityThresholdMs) || 75, 25), 2000),
        pollInterval: 20
      }
    });
    let sequence = 0;
    const dispatch = async (event, changedPath) => {
      try {
        const requested = path.resolve(changedPath);
        this.#assertContained(projectRoot, requested);
        if (event !== "unlink" && event !== "unlinkDir") {
          this.#assertContained(projectRoot, await realpath(requested));
        }
        await onChange({
          schemaVersion: 1,
          projectId,
          sequence: ++sequence,
          event,
          path: path.relative(projectRoot, requested),
          occurredAt: new Date().toISOString()
        });
      } catch (error) {
        this.log.warn("Ignored unsafe or failed Projects filesystem event", { projectId, event, error: error.message });
      }
    };
    watcher.on("all", (event, changedPath) => { void dispatch(event, changedPath); });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new ProjectStoreError("WATCHER_TIMEOUT", `Workspace watcher did not become ready for ${projectId}`)), 5000);
      watcher.once("ready", () => { clearTimeout(timeout); resolve(); });
      watcher.once("error", error => { clearTimeout(timeout); reject(error); });
    });
    return {
      projectId,
      root: projectRoot,
      close: async () => watcher.close()
    };
  }

  async activateWorkspace(projectId) {
    this.#assertIdentifier(projectId, "project ID");
    return this.#withRepositoryLock("index", async () => {
      const index = await this.#readIndex();
      if (!index.projects.some(project => project.id === projectId)) {
        throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} is not registered`);
      }
      const next = WorkspaceIndexSchema.parse({ ...index, activeProject: projectId });
      await this.#writeIndex(next);
      return next;
    });
  }

  async associateFolder(projectId, input) {
    this.#assertIdentifier(input.id, "folder ID");
    const canonical = await realpath(path.resolve(input.path));
    if (!(await stat(canonical)).isDirectory()) throw new ProjectStoreError("INVALID_FOLDER", "Associated path must be a directory");
    return this.#withRepositoryLock("index", async () => {
      const index = await this.#readIndex();
      const registration = index.projects.find(project => project.id === projectId);
      if (!registration) throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} is not registered`);
      const folders = registration.associatedFolders || [];
      if (folders.some(folder => folder.id === input.id)) throw new ProjectStoreError("ALREADY_EXISTS", `Associated folder ${input.id} already exists`);
      const folder = {
        id: input.id,
        label: input.label || input.id,
        path: canonical,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        access: input.access || "read-write",
        created: new Date().toISOString()
      };
      const updated = WorkspaceRegistrationSchema.parse({ ...registration, associatedFolders: [...folders, folder], updated: new Date().toISOString() });
      await this.#writeIndex({ ...index, projects: index.projects.map(project => project.id === projectId ? updated : project) });
      return folder;
    });
  }

  async listAssociatedFolders(projectId) {
    const index = await this.#readIndex();
    const registration = index.projects.find(project => project.id === projectId);
    if (!registration) throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} is not registered`);
    return [...(registration.associatedFolders || [])].sort((left, right) => left.id.localeCompare(right.id));
  }

  async removeAssociatedFolder(projectId, folderId) {
    this.#assertIdentifier(folderId, "folder ID");
    return this.#withRepositoryLock("index", async () => {
      const index = await this.#readIndex();
      const registration = index.projects.find(project => project.id === projectId);
      if (!registration) throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} is not registered`);
      const folders = registration.associatedFolders || [];
      if (!folders.some(folder => folder.id === folderId)) throw new ProjectStoreError("NOT_FOUND", `Associated folder ${folderId} was not found`);
      const updated = WorkspaceRegistrationSchema.parse({ ...registration, associatedFolders: folders.filter(folder => folder.id !== folderId), updated: new Date().toISOString() });
      await this.#writeIndex({ ...index, projects: index.projects.map(project => project.id === projectId ? updated : project) });
      return { projectId, folderId, removed: true };
    });
  }

  async resolveReference(sourceProjectId, reference) {
    const parsedReference = ProjectReferenceSchema.parse(reference);
    const projectMatch = /^project:([^/]+)\/(task|document|milestone|procedure|routine|schedule|artifact)\/(.+)$/u.exec(parsedReference);
    try {
      if (projectMatch) {
        const [, targetProjectId, entityType, entityId] = projectMatch;
        const targetRoot = await this.#verifiedProjectRoot(targetProjectId);
        let target;
        if (entityType === "task") target = await this.readTask(targetProjectId, entityId);
        else if (entityType === "document") target = await this.readDocument(targetProjectId, entityId);
        else if (entityType === "milestone") target = await this.readMilestone(targetProjectId, entityId);
        else if (entityType === "procedure") target = await this.readProcedure(targetProjectId, entityId);
        else if (entityType === "artifact") target = await this.#resolveProjectPath(targetRoot, path.join("artifacts", entityId));
        else target = await this.#resolveAutomationReference(targetRoot, entityType, entityId);
        return { reference: parsedReference, status: "resolved", sourceProjectId, targetProjectId, entityType, entityId, target };
      }

      const [, folderId, relativePath] = /^folder:([^/]+)\/(.+)$/u.exec(parsedReference);
      const folder = (await this.listAssociatedFolders(sourceProjectId)).find(item => item.id === folderId);
      if (!folder) return { reference: parsedReference, status: "unavailable", sourceProjectId, reason: "FOLDER_ASSOCIATION_NOT_FOUND" };
      const canonicalRoot = await realpath(folder.path);
      if (canonicalRoot !== folder.path) return { reference: parsedReference, status: "unavailable", sourceProjectId, reason: "FOLDER_ASSOCIATION_MOVED" };
      const target = await this.#resolveProjectPath(canonicalRoot, relativePath);
      return { reference: parsedReference, status: "resolved", sourceProjectId, folderId, target };
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "NOT_FOUND") {
        return { reference: parsedReference, status: "unavailable", sourceProjectId, reason: "TARGET_NOT_FOUND" };
      }
      throw error;
    }
  }

  async createTask(projectId, input, options = {}) {
    const now = new Date().toISOString();
    const { body = "", ...frontmatter } = input;
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    // A person says "add a task to call the plumber": no id, no lane. The id is the title's slug
    // (made unique), the lane is the backlog. `frontmatter` stays the caller's own input, so an
    // idempotent retry still matches what was first asked.
    const id = frontmatter.id ?? await this.#freeIdentifier(frontmatter.title,
      async (candidate) => Boolean(await this.#locateTask(projectRoot, candidate)));
    const metadata = TaskFrontmatterSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      dependencies: [], assignees: [], tags: [], archived: false,
      ...frontmatter,
      id,
      status: this.#assertStatus(frontmatter.status ?? "backlog"),
      created: frontmatter.created || now,
      updated: frontmatter.updated || now
    });
    const filePath = path.join(projectRoot, "tasks", metadata.status, `${metadata.id}-${slugify(metadata.title)}.md`);
    return this.#withRepositoryLock(projectId, async () => {
      return this.#withIdempotency(projectRoot, options.idempotencyKey, "task.create", { frontmatter, body, dryRun: Boolean(options.dryRun) }, async () => {
        await this.#validateTaskDependencies(projectId, metadata.id, metadata.dependencies);
        await this.#assertCreatablePath(projectRoot, filePath);
        try {
          await access(filePath);
          throw new ProjectStoreError("ALREADY_EXISTS", `Task ${metadata.id} already exists`);
        } catch (error) {
          if (error instanceof ProjectStoreError) throw error;
          if (error.code !== "ENOENT") throw error;
        }
        const content = serializeMarkdownRecord(metadata, body, TaskFrontmatterSchema);
        this.#assertContentSize(content);
        const result = this.#taskResult(filePath, content);
        if (!options.dryRun) {
          await writeAtomic(filePath, content, { mode: 0o600 });
          await this.#recordActivity(projectRoot, "task.create", "task", metadata.id, result.revision, options.actor);
        }
        return result;
      }, async () => {
        const existingPath = await this.#locateTask(projectRoot, metadata.id);
        if (!existingPath) return null;
        const existing = this.#taskResult(existingPath, await this.#readBoundedFile(existingPath));
        return this.#matchesCreate(existing, frontmatter, body) ? existing : null;
      });
    });
  }

  async readTask(projectId, taskId) {
    this.#assertIdentifier(taskId, "task ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const located = await this.#locateTask(projectRoot, taskId);
    if (!located) throw new ProjectStoreError("NOT_FOUND", `Task ${taskId} was not found`);
    const content = await this.#readBoundedFile(located);
    return this.#taskResult(located, content);
  }

  async listTasks(projectId, options = {}) {
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const statuses = options.status ? [this.#assertStatus(options.status)] : TASK_STATUSES;
    const tasks = [];
    for (const status of statuses) {
      const directory = path.join(projectRoot, "tasks", status);
      let entries = [];
      try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const inStatus = [];
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !TASK_FILE_PATTERN.test(entry.name)) continue;
        const filePath = path.join(directory, entry.name);
        const content = await this.#readBoundedFile(filePath);
        const task = this.#taskResult(filePath, content);
        if (options.includeArchived || !task.metadata.archived) inStatus.push(task);
      }
      // In the order they were made, not by name: "the first beta task" is the one planned first. s07a (2026-12-10):
      // listed alphabetically, the reviewer took "Fix top blockers…" for the first task and blocked marking
      // "Recruit beta testers" done.
      tasks.push(...inStatus.sort(byCreated));
    }
    return tasks;
  }

  async updateTask(projectId, taskId, patch, options = {}) {
    this.#assertIdentifier(taskId, "task ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => {
      const fingerprintInput = { taskId, patch, dryRun: Boolean(options.dryRun), ifMatch: options.ifMatch || null };
      return this.#withIdempotency(projectRoot, options.idempotencyKey, "task.update", fingerprintInput, async () => {
      const currentPath = await this.#locateTask(projectRoot, taskId);
      if (!currentPath) throw new ProjectStoreError("NOT_FOUND", `Task ${taskId} was not found`);
      const currentContent = await this.#readBoundedFile(currentPath);
      const current = parseMarkdownRecord(currentContent, TaskFrontmatterSchema, currentPath);
      this.#assertRevision(options.ifMatch, current.revision, taskId);
      const metadataPatch = patch.metadata || Object.fromEntries(
        Object.entries(patch).filter(([key]) => key !== "body")
      );
      const currentLane = path.basename(path.dirname(currentPath));
      const metadata = TaskFrontmatterSchema.parse({
        ...current.metadata,
        status: currentLane,
        ...metadataPatch,
        id: taskId,
        updated: new Date().toISOString()
      });
      metadata.status = this.#assertStatus(metadata.status);
      await this.#validateTaskDependencies(projectId, taskId, metadata.dependencies);
      const body = Object.hasOwn(patch, "body") ? patch.body : current.body;
      const nextContent = serializeMarkdownRecord(metadata, body, TaskFrontmatterSchema);
      this.#assertContentSize(nextContent);
      const nextPath = path.join(projectRoot, "tasks", metadata.status, path.basename(currentPath));
      await this.#assertCreatablePath(projectRoot, nextPath);
      if (!options.dryRun) {
        await writeAtomic(nextPath, nextContent, { mode: 0o600 });
        if (nextPath !== currentPath) await rm(currentPath);
        await this.#recordActivity(projectRoot, nextPath === currentPath ? "task.update" : "task.move", "task", taskId, revisionOf(nextContent), options.actor);
      }
      return this.#taskResult(nextPath, nextContent);
      }, async () => {
        const existingPath = await this.#locateTask(projectRoot, taskId);
        if (!existingPath) return null;
        const existing = this.#taskResult(existingPath, await this.#readBoundedFile(existingPath));
        return this.#matchesPatch(existing, patch) ? existing : null;
      });
    });
  }

  async moveTask(projectId, taskId, status, options = {}) {
    return this.updateTask(projectId, taskId, { metadata: { status: this.#assertStatus(status) } }, options);
  }

  async claimTask(projectId, taskId, actor, options = {}) {
    const claimant = String(actor || "").trim();
    if (!claimant || claimant.length > 160) throw new ProjectStoreError("INVALID_ARGUMENT", "Claim actor must contain 1-160 characters");
    const current = await this.readTask(projectId, taskId);
    if (current.metadata.assignees.length > 0 && !current.metadata.assignees.includes(claimant)) {
      throw new ProjectStoreError("TASK_ALREADY_CLAIMED", `Task ${taskId} is already claimed`, { assignees: current.metadata.assignees });
    }
    if (current.metadata.assignees.includes(claimant)) return { ...current, idempotentReplay: true };
    return this.updateTask(projectId, taskId, { metadata: { assignees: [claimant] } }, {
      ...options, actor: options.actor || claimant, ifMatch: options.ifMatch || current.revision
    });
  }

  async releaseTask(projectId, taskId, actor, options = {}) {
    const claimant = String(actor || "").trim();
    if (!claimant || claimant.length > 160) throw new ProjectStoreError("INVALID_ARGUMENT", "Release actor must contain 1-160 characters");
    const current = await this.readTask(projectId, taskId);
    if (current.metadata.assignees.length === 0) return { ...current, idempotentReplay: true };
    if (!current.metadata.assignees.includes(claimant)) {
      throw new ProjectStoreError("TASK_CLAIM_MISMATCH", `Task ${taskId} is claimed by another actor`, { assignees: current.metadata.assignees });
    }
    return this.updateTask(projectId, taskId, { metadata: { assignees: [] } }, {
      ...options, actor: options.actor || claimant, ifMatch: options.ifMatch || current.revision
    });
  }

  async archiveTask(projectId, taskId, options = {}) {
    const current = await this.readTask(projectId, taskId);
    if (current.metadata.archived) return { ...current, idempotentReplay: true };
    return this.updateTask(projectId, taskId, { metadata: { archived: true } }, {
      ...options, ifMatch: options.ifMatch || current.revision
    });
  }

  async addTaskComment(projectId, taskId, input, options = {}) {
    this.#assertIdentifier(taskId, "task ID");
    const { body = "", ...frontmatter } = input;
    const metadata = TaskCommentFrontmatterSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      ...frontmatter,
      taskId,
      created: frontmatter.created || new Date().toISOString()
    });
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => {
      if (!await this.#locateTask(projectRoot, taskId)) throw new ProjectStoreError("NOT_FOUND", `Task ${taskId} was not found`);
      return this.#withIdempotency(projectRoot, options.idempotencyKey, "task.comment", { taskId, frontmatter, body, dryRun: Boolean(options.dryRun) }, async () => {
        const commentsRoot = options.dryRun
          ? path.join(projectRoot, "comments", taskId)
          : await this.#ensureContainedDirectory(projectRoot, projectRoot, `comments/${taskId}`);
        const filePath = path.join(commentsRoot, `${metadata.id}.md`);
        this.#assertContained(projectRoot, filePath);
        if (!options.dryRun) {
          await this.#assertCreatablePath(projectRoot, filePath);
          try {
            await access(filePath);
            throw new ProjectStoreError("ALREADY_EXISTS", `Comment ${metadata.id} already exists`);
          } catch (error) {
            if (error instanceof ProjectStoreError) throw error;
            if (error.code !== "ENOENT") throw error;
          }
        }
        const content = serializeMarkdownRecord(metadata, body, TaskCommentFrontmatterSchema);
        this.#assertContentSize(content);
        const result = this.#commentResult(filePath, content);
        if (!options.dryRun) {
          await writeAtomic(filePath, content, { mode: 0o600 });
          await this.#recordActivity(projectRoot, "task.comment", "comment", metadata.id, result.revision, options.actor || metadata.author);
        }
        return result;
      }, async () => {
        try {
          const existing = await this.readTaskComment(projectId, taskId, metadata.id);
          return this.#matchesCreate(existing, frontmatter, body) ? existing : null;
        } catch (error) {
          if (error.code === "NOT_FOUND") return null;
          throw error;
        }
      });
    });
  }

  async readTaskComment(projectId, taskId, commentId) {
    this.#assertIdentifier(taskId, "task ID");
    this.#assertIdentifier(commentId, "comment ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const requested = path.join(projectRoot, "comments", taskId, `${commentId}.md`);
    let filePath;
    try { filePath = await realpath(requested); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("NOT_FOUND", `Comment ${commentId} was not found`);
      throw error;
    }
    this.#assertContained(projectRoot, filePath);
    return this.#commentResult(filePath, await this.#readBoundedFile(filePath));
  }

  async listTaskComments(projectId, taskId) {
    this.#assertIdentifier(taskId, "task ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const directory = path.join(projectRoot, "comments", taskId);
    let entries = [];
    try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const comments = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !TASK_FILE_PATTERN.test(entry.name)) continue;
      const canonical = await realpath(path.join(directory, entry.name));
      this.#assertContained(projectRoot, canonical);
      comments.push(this.#commentResult(canonical, await this.#readBoundedFile(canonical)));
    }
    return comments;
  }

  async addAttachment(projectId, input, options = {}) {
    const { contentBase64, ...requestedMetadata } = input;
    this.#assertIdentifier(requestedMetadata.id, "attachment ID");
    const content = this.#decodeBase64(contentBase64);
    if (content.byteLength > this.maxAttachmentBytes) {
      throw new ProjectStoreError("ATTACHMENT_TOO_LARGE", "Attachment exceeds the configured size limit", { size: content.byteLength, limit: this.maxAttachmentBytes });
    }
    const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
    if (requestedMetadata.digest && requestedMetadata.digest !== digest) {
      throw new ProjectStoreError("DIGEST_MISMATCH", "Attachment digest does not match its content", { expected: requestedMetadata.digest, actual: digest });
    }
    const metadata = AttachmentMetadataSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      ...requestedMetadata,
      size: content.byteLength,
      digest,
      created: requestedMetadata.created || new Date().toISOString()
    });
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => this.#withIdempotency(
      projectRoot, options.idempotencyKey, "attachment.add",
      { metadata: requestedMetadata, digest, dryRun: Boolean(options.dryRun) },
      async () => {
        const directory = options.dryRun
          ? path.join(projectRoot, "attachments", metadata.id)
          : await this.#ensureContainedDirectory(projectRoot, projectRoot, `attachments/${metadata.id}`);
        const metadataPath = path.join(directory, "metadata.yaml");
        const contentPath = path.join(directory, metadata.filename);
        this.#assertContained(projectRoot, metadataPath);
        this.#assertContained(projectRoot, contentPath);
        if (!options.dryRun) {
          try {
            await access(metadataPath);
            throw new ProjectStoreError("ALREADY_EXISTS", `Attachment ${metadata.id} already exists`);
          } catch (error) {
            if (error instanceof ProjectStoreError) throw error;
            if (error.code !== "ENOENT") throw error;
          }
          await writeAtomic(contentPath, content, { mode: 0o600 });
          await writeAtomic(metadataPath, stringifyYaml(metadata, { lineWidth: 0 }), { mode: 0o600 });
          await this.#recordActivity(projectRoot, "attachment.add", "attachment", metadata.id, digest, options.actor || metadata.author);
        }
        return { metadata, path: contentPath, readOnly: false };
      },
      async () => {
        try {
          const existing = await this.readAttachment(projectId, metadata.id);
          return existing.metadata.digest === digest && existing.metadata.filename === metadata.filename ? existing : null;
        } catch (error) {
          if (error.code === "NOT_FOUND") return null;
          throw error;
        }
      }
    ));
  }

  async readAttachment(projectId, attachmentId, options = {}) {
    this.#assertIdentifier(attachmentId, "attachment ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const requestedDirectory = path.join(projectRoot, "attachments", attachmentId);
    let directory;
    try { directory = await realpath(requestedDirectory); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("NOT_FOUND", `Attachment ${attachmentId} was not found`);
      throw error;
    }
    this.#assertContained(projectRoot, directory);
    const metadataPath = await realpath(path.join(directory, "metadata.yaml"));
    this.#assertContained(projectRoot, metadataPath);
    const metadata = AttachmentMetadataSchema.parse(parseYaml(await this.#readBoundedFile(metadataPath)));
    if (metadata.id !== attachmentId) throw new ProjectStoreError("ATTACHMENT_ID_MISMATCH", "Attachment metadata ID differs from its directory");
    const contentPath = await realpath(path.join(directory, metadata.filename));
    this.#assertContained(projectRoot, contentPath);
    const content = await this.#readBoundedBuffer(contentPath, this.maxAttachmentBytes);
    const actualDigest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
    if (content.byteLength !== metadata.size || actualDigest !== metadata.digest) {
      throw new ProjectStoreError("DIGEST_MISMATCH", "Attachment content differs from its metadata", { expected: metadata.digest, actual: actualDigest });
    }
    return {
      metadata,
      path: contentPath,
      readOnly: false,
      ...(options.includeContent ? { contentBase64: content.toString("base64") } : {})
    };
  }

  async listAttachments(projectId) {
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const attachmentsRoot = path.join(projectRoot, "attachments");
    let entries = [];
    try { entries = await readdir(attachmentsRoot, { withFileTypes: true }); } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const attachments = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(entry.name)) continue;
      attachments.push(await this.readAttachment(projectId, entry.name));
    }
    return attachments;
  }

  async removeAttachment(projectId, attachmentId, options = {}) {
    this.#assertIdentifier(attachmentId, "attachment ID");
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => this.#withIdempotency(
      projectRoot, options.idempotencyKey, "attachment.remove", { attachmentId, dryRun: Boolean(options.dryRun) },
      async () => {
        const current = await this.readAttachment(projectId, attachmentId);
        if (!options.dryRun) {
          const directory = path.dirname(current.path);
          this.#assertContained(projectRoot, directory);
          await rm(directory, { recursive: true, force: false });
          await this.#recordActivity(projectRoot, "attachment.remove", "attachment", attachmentId, current.metadata.digest, options.actor);
        }
        return { attachmentId, metadata: current.metadata, removed: !options.dryRun };
      },
      async () => {
        try { await this.readAttachment(projectId, attachmentId); return null; } catch (error) {
          if (error.code === "NOT_FOUND") return { attachmentId, removed: true };
          throw error;
        }
      }
    ));
  }

  async searchTasks(projectId, query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (!needle) throw new ProjectStoreError("INVALID_ARGUMENT", "Search query cannot be empty");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    const tasks = await this.listTasks(projectId, options);
    return tasks.filter(task => `${task.metadata.title}\n${task.body}`.toLocaleLowerCase().includes(needle)).slice(0, limit);
  }

  createDocument(projectId, input, options) { return this.#createEntity(projectId, "document", input, options); }
  readDocument(projectId, documentId) { return this.#readEntity(projectId, "document", documentId); }
  listDocuments(projectId) { return this.#listEntities(projectId, "document"); }
  updateDocument(projectId, documentId, patch, options) { return this.#updateEntity(projectId, "document", documentId, patch, options); }
  searchDocuments(projectId, query, options) { return this.#searchEntities(projectId, "document", query, options); }

  async listActivity(projectId, options = {}) {
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const directory = path.join(projectRoot, "activity");
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    let entries = [];
    try { entries = await readdir(directory); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const records = [];
    for (const name of entries.filter(name => name.endsWith(".json")).sort().reverse().slice(0, limit)) {
      const filePath = await realpath(path.join(directory, name));
      this.#assertContained(projectRoot, filePath);
      records.push(ActivityRecordSchema.parse(JSON.parse(await this.#readBoundedFile(filePath))));
    }
    return records;
  }

  createMilestone(projectId, input, options) { return this.#createEntity(projectId, "milestone", input, options); }
  readMilestone(projectId, milestoneId) { return this.#readEntity(projectId, "milestone", milestoneId); }
  listMilestones(projectId) { return this.#listEntities(projectId, "milestone"); }
  updateMilestone(projectId, milestoneId, patch, options) { return this.#updateEntity(projectId, "milestone", milestoneId, patch, options); }

  createWorkflow(projectId, input, options) { return this.#createEntity(projectId, "workflow", input, options); }
  readWorkflow(projectId, workflowId) { return this.#readEntity(projectId, "workflow", workflowId); }
  listWorkflows(projectId) { return this.#listEntities(projectId, "workflow"); }
  updateWorkflow(projectId, workflowId, patch, options) { return this.#updateEntity(projectId, "workflow", workflowId, patch, options); }

  createProcedure(projectId, input, options) { return this.#createEntity(projectId, "procedure", input, options); }
  readProcedure(projectId, procedureId) { return this.#readEntity(projectId, "procedure", procedureId); }
  listProcedures(projectId) { return this.#listEntities(projectId, "procedure"); }
  updateProcedure(projectId, procedureId, patch, options) { return this.#updateEntity(projectId, "procedure", procedureId, patch, options); }

  async doctor(projectId) {
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const findings = [];
    for (const status of TASK_STATUSES) {
      const directory = path.join(projectRoot, "tasks", status);
      let entries = [];
      try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
        if (error.code !== "ENOENT") findings.push({ code: "DIRECTORY_UNREADABLE", path: directory, message: error.message });
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const filePath = path.join(directory, entry.name);
        try {
          const task = this.#taskResult(filePath, await this.#readBoundedFile(filePath));
          if (task.metadata.status !== status) {
            findings.push({ code: "TASK_STATUS_PATH_MISMATCH", path: filePath, expected: status, actual: task.metadata.status });
          }
          if (`${task.metadata.id}.md` !== entry.name && !entry.name.startsWith(`${task.metadata.id}-`)) {
            findings.push({ code: "TASK_ID_PATH_MISMATCH", path: filePath, expected: `${task.metadata.id}[-slug].md` });
          }
        } catch (error) {
          findings.push({ code: error.code || "INVALID_TASK", path: filePath, message: error.message });
        }
      }
    }
    for (const entityType of Object.keys(ENTITY_CONFIG)) {
      const config = ENTITY_CONFIG[entityType];
      const directory = path.join(projectRoot, config.directory);
      let entries = [];
      try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
        if (error.code !== "ENOENT") findings.push({ code: "DIRECTORY_UNREADABLE", path: directory, message: error.message });
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const filePath = path.join(directory, entry.name);
        try {
          const entity = this.#entityResult(entityType, filePath, await this.#readBoundedFile(filePath));
          if (entity.legacy) findings.push({ code: "LEGACY_PROJECT_FILE", path: filePath, message: entity.diagnostic.message });
        } catch (error) {
          findings.push({ code: error.code || `INVALID_${entityType.toUpperCase()}`, path: filePath, message: error.message });
        }
      }
    }
    return { ok: findings.length === 0, projectRoot, findings };
  }

  async #createEntity(projectId, entityType, input, options = {}) {
    const config = this.#entityConfig(entityType);
    const now = new Date().toISOString();
    const { body = "", ...frontmatter } = input;
    // No id given: the title's slug, made unique (a person names a document, not its id).
    const generated = frontmatter.id ?? await this.#freeIdentifier(frontmatter.title, async (candidate) => {
      try { await access(path.join(await this.#verifiedProjectRoot(projectId), config.directory, `${candidate}.md`)); return true; } catch { return false; }
    });
    const entityId = this.#assertEntityId(entityType, generated);
    const metadata = config.schema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      ...frontmatter,
      id: entityId,
      created: frontmatter.created || now,
      updated: frontmatter.updated || now
    });
    if (entityType === "milestone" && !["planned", "active", "complete", "archived"].includes(metadata.status)) {
      throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown milestone status: ${metadata.status}`);
    }
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    let filePath = path.join(projectRoot, config.directory, `${entityId}.md`);
    return this.#withRepositoryLock(projectId, async () => {
      return this.#withIdempotency(projectRoot, options.idempotencyKey, `${entityType}.create`, { frontmatter, body, dryRun: Boolean(options.dryRun) }, async () => {
      if (entityType === "document") {
        const baseDirectory = await realpath(path.join(projectRoot, config.directory));
        const relativeParent = path.dirname(entityId);
        if (relativeParent !== ".") await this.#ensureContainedDirectory(projectRoot, baseDirectory, relativeParent);
        filePath = path.join(baseDirectory, `${entityId}.md`);
      }
      await this.#assertCreatablePath(projectRoot, filePath);
      try {
        await access(filePath);
        throw new ProjectStoreError("ALREADY_EXISTS", `${entityType} ${entityId} already exists`);
      } catch (error) {
        if (error instanceof ProjectStoreError) throw error;
        if (error.code !== "ENOENT") throw error;
      }
      const content = serializeMarkdownRecord(metadata, body, config.schema);
      this.#assertContentSize(content);
      const result = this.#entityResult(entityType, filePath, content);
      if (!options.dryRun) {
        await writeAtomic(filePath, content, { mode: 0o600 });
        await this.#recordActivity(projectRoot, `${entityType}.create`, entityType, entityId, result.revision, options.actor);
      }
      return result;
      }, async () => {
        try {
          const existing = await this.#readEntity(projectId, entityType, entityId);
          return this.#matchesCreate(existing, frontmatter, body) ? existing : null;
        } catch (error) {
          if (error.code === "NOT_FOUND") return null;
          throw error;
        }
      });
    });
  }

  async #readEntity(projectId, entityType, entityId) {
    const config = this.#entityConfig(entityType);
    this.#assertEntityId(entityType, entityId);
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const requested = path.join(projectRoot, config.directory, `${entityId}.md`);
    let filePath;
    try { filePath = await realpath(requested); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("NOT_FOUND", `${entityType} ${entityId} was not found`);
      throw error;
    }
    this.#assertContained(projectRoot, filePath);
    return this.#entityResult(entityType, filePath, await this.#readBoundedFile(filePath));
  }

  async #listEntities(projectId, entityType) {
    const config = this.#entityConfig(entityType);
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    const directory = path.join(projectRoot, config.directory);
    let entries = [];
    try { entries = await readdir(directory, { recursive: true }); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const results = [];
    for (const relativePath of entries.sort((a, b) => a.localeCompare(b))) {
      if (!relativePath.endsWith(".md")) continue;
      const requested = path.join(directory, relativePath);
      let filePath;
      try { filePath = await realpath(requested); } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      this.#assertContained(projectRoot, filePath);
      const info = await stat(filePath);
      if (!info.isFile()) continue;
      results.push(this.#entityResult(entityType, filePath, await this.#readBoundedFile(filePath), relativePath.slice(0, -3)));
    }
    return results;
  }

  async #updateEntity(projectId, entityType, entityId, patch, options = {}) {
    const config = this.#entityConfig(entityType);
    const projectRoot = await this.#verifiedProjectRoot(projectId);
    return this.#withRepositoryLock(projectId, async () => {
      return this.#withIdempotency(projectRoot, options.idempotencyKey, `${entityType}.update`, { entityId, patch, dryRun: Boolean(options.dryRun), ifMatch: options.ifMatch || null }, async () => {
      const current = await this.#readEntity(projectId, entityType, entityId);
      this.#assertRevision(options.ifMatch, current.revision, entityId, entityType);
      const metadataPatch = patch.metadata || Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "body"));
      const metadata = config.schema.parse({
        ...current.metadata,
        ...metadataPatch,
        id: entityId,
        updated: new Date().toISOString()
      });
      if (entityType === "milestone" && !["planned", "active", "complete", "archived"].includes(metadata.status)) {
        throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown milestone status: ${metadata.status}`);
      }
      const body = Object.hasOwn(patch, "body") ? patch.body : current.body;
      const content = serializeMarkdownRecord(metadata, body, config.schema);
      this.#assertContentSize(content);
      const result = this.#entityResult(entityType, current.path, content);
      if (!options.dryRun) {
        await writeAtomic(current.path, content, { mode: 0o600 });
        await this.#recordActivity(projectRoot, `${entityType}.update`, entityType, entityId, result.revision, options.actor);
      }
      return result;
      }, async () => {
        try {
          const existing = await this.#readEntity(projectId, entityType, entityId);
          return this.#matchesPatch(existing, patch) ? existing : null;
        } catch (error) {
          if (error.code === "NOT_FOUND") return null;
          throw error;
        }
      });
    });
  }

  async #searchEntities(projectId, entityType, query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (!needle) throw new ProjectStoreError("INVALID_ARGUMENT", "Search query cannot be empty");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    return (await this.#listEntities(projectId, entityType))
      .filter(entity => `${entity.metadata.title}\n${entity.body}`.toLocaleLowerCase().includes(needle))
      .slice(0, limit);
  }

  async #validateTaskDependencies(projectId, taskId, dependencies) {
    if (dependencies.includes(taskId)) throw new ProjectStoreError("TASK_DEPENDENCY_CYCLE", "A task cannot depend on itself", { taskId });
    if (dependencies.length === 0) return;
    const tasks = await this.listTasks(projectId, { includeArchived: true });
    const graph = new Map(tasks.map(task => [task.metadata.id, task.metadata.dependencies]));
    for (const dependency of dependencies) {
      if (!graph.has(dependency)) throw new ProjectStoreError("TASK_DEPENDENCY_NOT_FOUND", `Dependency ${dependency} was not found`, { dependency });
    }
    graph.set(taskId, dependencies);
    const reachesTask = (candidate, visited = new Set()) => {
      if (candidate === taskId) return true;
      if (visited.has(candidate)) return false;
      visited.add(candidate);
      return (graph.get(candidate) || []).some(next => reachesTask(next, visited));
    };
    for (const dependency of dependencies) {
      if (reachesTask(dependency)) throw new ProjectStoreError("TASK_DEPENDENCY_CYCLE", `Dependency ${dependency} creates a cycle`, { taskId, dependency });
    }
  }

  #projectRoot(projectId) {
    this.#assertIdentifier(projectId, "project ID");
    return path.join(this.dataRoot, projectId);
  }

  async #verifiedProjectRoot(projectId) {
    this.#assertIdentifier(projectId, "project ID");
    const index = await this.#readIndex();
    const registration = index.projects.find(project => project.id === projectId);
    const requested = registration?.projectRoot || this.#projectRoot(projectId);
    let canonical;
    try { canonical = await realpath(requested); } catch (error) {
      if (error.code === "ENOENT") throw new ProjectStoreError("NOT_FOUND", `Project ${projectId} was not found`);
      throw error;
    }
    if (registration) {
      const registeredCanonical = await realpath(registration.projectRoot);
      if (canonical !== registeredCanonical) throw new ProjectStoreError("WORKSPACE_MOVED", `Project ${projectId} no longer resolves to its registered path`);
      this.#assertContained(await realpath(registration.root), canonical);
    } else {
      const canonicalDataRoot = await realpath(this.dataRoot);
      this.#assertContained(canonicalDataRoot, canonical);
    }
    if (!registration || registration.kind === "managed") {
      const descriptorPath = path.join(canonical, "project.yaml");
      const descriptor = parseYaml(await this.#readBoundedFile(descriptorPath));
      ProjectDescriptorSchema.parse(descriptor);
    }
    return canonical;
  }

  async #readIndex() {
    const indexPath = path.join(this.dataRoot, "index.yaml");
    try {
      return WorkspaceIndexSchema.parse(parseYaml(await this.#readBoundedFile(indexPath)));
    } catch (error) {
      if (error.code === "ENOENT") return WorkspaceIndexSchema.parse({ schemaVersion: PROJECT_SCHEMA_VERSION, activeProject: null, projects: [] });
      throw error;
    }
  }

  async #writeIndex(index) {
    // A registered workspace may be the first Projects operation in a clean
    // user context (notably `just pm` and source-backed Experience projects).
    // Unlike createManagedProject(), registration does not create a child
    // project directory first, so establish the index parent here at the
    // shared write boundary rather than relying on operation order.
    await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
    await writeAtomic(path.join(this.dataRoot, "index.yaml"), stringifyYaml(WorkspaceIndexSchema.parse(index), { lineWidth: 0 }), { mode: 0o600 });
  }

  async #upsertRegistration(registration, options = {}) {
    return this.#withRepositoryLock("index", async () => {
      const index = await this.#readIndex();
      const existing = index.projects.find(project => project.id === registration.id);
      if (existing && !options.replace) throw new ProjectStoreError("ALREADY_EXISTS", `Project ${registration.id} is already registered`);
      const projects = index.projects.filter(project => project.id !== registration.id);
      projects.push(existing ? { ...registration, created: existing.created } : registration);
      const next = WorkspaceIndexSchema.parse({
        ...index,
        activeProject: options.activate ? registration.id : index.activeProject,
        projects
      });
      await this.#writeIndex(next);
      return next;
    });
  }

  async #locateTask(projectRoot, taskId) {
    for (const status of TASK_STATUSES) {
      const directory = path.join(projectRoot, "tasks", status);
      let names = [];
      try { names = await readdir(directory); } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const likelyNames = names.filter(name => name === `${taskId}.md` || name.startsWith(`${taskId}-`));
      for (const name of likelyNames) {
        const candidate = path.join(directory, name);
        const canonical = await realpath(candidate);
        this.#assertContained(projectRoot, canonical);
        const task = this.#taskResult(canonical, await this.#readBoundedFile(canonical));
        if (task.metadata.id === taskId) return canonical;
      }
    }
    return null;
  }

  async #assertCreatablePath(projectRoot, target) {
    this.#assertContained(projectRoot, path.resolve(target));
    const canonicalParent = await realpath(path.dirname(target));
    this.#assertContained(projectRoot, canonicalParent);
  }

  #assertContained(root, candidate) {
    const relative = path.relative(root, candidate);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) return;
    throw new ProjectStoreError("PATH_OUTSIDE_PROJECT", "Path escapes the registered project root");
  }

  #assertIdentifier(value, label) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(String(value || ""))) {
      throw new ProjectStoreError("INVALID_ARGUMENT", `Invalid ${label}`);
    }
    return value;
  }

  #assertEntityId(entityType, value) {
    if (entityType !== "document") return this.#assertIdentifier(value, `${entityType} ID`);
    const candidate = String(value || "");
    if (candidate.length > 500 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(candidate)
      || candidate.split("/").some(segment => !segment || segment === "." || segment === "..")) {
      throw new ProjectStoreError("INVALID_ARGUMENT", "Invalid document ID");
    }
    return candidate;
  }

  async #ensureContainedDirectory(projectRoot, baseDirectory, relativeDirectory) {
    let current = baseDirectory;
    for (const segment of relativeDirectory.split("/")) {
      const requested = path.join(current, segment);
      try { await mkdir(requested, { mode: 0o700 }); } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      current = await realpath(requested);
      this.#assertContained(projectRoot, current);
    }
    return current;
  }

  /** The lane for a status, accepting the everyday words for each ("to do", "finished"). */
  #assertStatus(status) {
    const word = String(status ?? "").trim().toLocaleLowerCase().replace(/[\s_]+/gu, "-");
    const lane = TASK_STATUSES.includes(word) ? word : TASK_STATUS_WORDS[word];
    if (!lane) throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown task status: ${status}. Use one of: ${TASK_STATUSES.join(", ")}`);
    return lane;
  }

  /** The title's slug, or the first free "<slug>-2", "<slug>-3", ... when taken. */
  async #freeIdentifier(title, taken) {
    const base = slugify(title).slice(0, 100).replace(/-+$/u, "") || "item";
    for (let n = 1; n < 1000; n += 1) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (!await taken(candidate)) return candidate;
    }
    throw new ProjectStoreError("ALREADY_EXISTS", `No free id for ${base}`);
  }

  #assertRevision(ifMatch, currentRevision, entityId, entityType = "Task") {
    if (ifMatch && ifMatch !== currentRevision) {
      throw new ProjectStoreError("REVISION_CONFLICT", `${entityType} ${entityId} changed since it was read`, { currentRevision });
    }
  }

  #entityConfig(entityType) {
    const config = ENTITY_CONFIG[entityType];
    if (!config) throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown project entity type: ${entityType}`);
    return config;
  }

  async #readBoundedFile(filePath) {
    const info = await stat(filePath);
    if (!info.isFile()) throw new ProjectStoreError("UNSUPPORTED_FILE", "Project entry is not a regular file");
    if (info.size > this.maxFileBytes) throw new ProjectStoreError("FILE_TOO_LARGE", "Project file exceeds the configured size limit", { size: info.size, limit: this.maxFileBytes });
    return readFile(filePath, "utf8");
  }

  async #readBoundedBuffer(filePath, limit) {
    const info = await stat(filePath);
    if (!info.isFile()) throw new ProjectStoreError("UNSUPPORTED_FILE", "Attachment is not a regular file");
    if (info.size > limit) throw new ProjectStoreError("ATTACHMENT_TOO_LARGE", "Attachment exceeds the configured size limit", { size: info.size, limit });
    return readFile(filePath);
  }

  #decodeBase64(value) {
    const encoded = String(value || "");
    const maximumEncodedLength = 4 * Math.ceil(this.maxAttachmentBytes / 3);
    if (encoded.length > maximumEncodedLength) {
      throw new ProjectStoreError("ATTACHMENT_TOO_LARGE", "Encoded attachment exceeds the configured size limit", { encodedSize: encoded.length, limit: maximumEncodedLength });
    }
    if (!encoded || encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new ProjectStoreError("INVALID_BASE64", "Attachment content must be canonical base64");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.toString("base64") !== encoded) throw new ProjectStoreError("INVALID_BASE64", "Attachment content must be canonical base64");
    return decoded;
  }

  #assertContentSize(content) {
    const size = Buffer.byteLength(content, "utf8");
    if (size > this.maxFileBytes) throw new ProjectStoreError("FILE_TOO_LARGE", "Project file exceeds the configured size limit", { size, limit: this.maxFileBytes });
  }

  #taskResult(filePath, content) {
    const parsed = parseMarkdownRecord(content, TaskFrontmatterSchema, filePath);
    return { ...parsed, path: filePath, revision: revisionOf(content) };
  }

  #commentResult(filePath, content) {
    const parsed = parseMarkdownRecord(content, TaskCommentFrontmatterSchema, filePath);
    return { ...parsed, type: "comment", path: filePath, revision: revisionOf(content) };
  }

  #entityResult(entityType, filePath, content, fallbackId = path.basename(filePath, ".md")) {
    const config = this.#entityConfig(entityType);
    try {
      const parsed = parseMarkdownRecord(content, config.schema, filePath);
      return {
        ...parsed,
        metadata: { id: fallbackId, ...parsed.metadata },
        type: entityType,
        path: filePath,
        revision: revisionOf(content),
        legacy: false
      };
    } catch (error) {
      if (entityType !== "document" && entityType !== "procedure" && entityType !== "workflow") throw error;
      const heading = /^#\s+(.+)$/mu.exec(content)?.[1]?.trim();
      return {
        metadata: { id: fallbackId, title: heading || path.basename(filePath, ".md") },
        body: content,
        type: entityType,
        path: filePath,
        revision: revisionOf(content),
        legacy: true,
        diagnostic: { code: error.code || "INVALID_PROJECT_FILE", message: error.message }
      };
    }
  }

  async #resolveProjectPath(root, relativePath) {
    const canonical = await realpath(path.join(root, relativePath));
    this.#assertContained(root, canonical);
    const info = await stat(canonical);
    return { path: canonical, kind: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other", size: info.size };
  }

  async #resolveAutomationReference(projectRoot, kind, id) {
    const automationRoot = path.join(projectRoot, "automation");
    const manifest = parseYaml(await this.#readBoundedFile(path.join(automationRoot, "manifest.yaml")));
    const entry = Array.isArray(manifest?.artifacts)
      ? manifest.artifacts.find(candidate => candidate?.kind === kind && candidate?.id === id)
      : null;
    if (!entry || typeof entry.path !== "string") throw new ProjectStoreError("NOT_FOUND", `Project automation ${kind} ${id} was not found`);
    const target = await this.#resolveProjectPath(automationRoot, entry.path);
    return { ...target, version: entry.version, digest: entry.digest };
  }

  async #recordActivity(projectRoot, operation, entityType, entityId, revision, actor) {
    const timestamp = new Date().toISOString();
    const record = ActivityRecordSchema.parse({
      schemaVersion: PROJECT_SCHEMA_VERSION,
      id: `ACT-${randomUUID()}`,
      timestamp,
      operation,
      entityType,
      entityId,
      actor,
      revision
    });
    const activityDirectory = path.join(projectRoot, "activity");
    await mkdir(activityDirectory, { recursive: true, mode: 0o700 });
    this.#assertContained(projectRoot, await realpath(activityDirectory));
    const sortableTimestamp = timestamp.replace(/[-:.TZ]/gu, "");
    await writeAtomic(path.join(activityDirectory, `${sortableTimestamp}-${record.id}.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return record;
  }

  #matchesCreate(existing, frontmatter, body) {
    if (existing.body !== body) return false;
    return Object.entries(frontmatter).every(([key, value]) => canonicalJson(existing.metadata[key]) === canonicalJson(value));
  }

  #matchesPatch(existing, patch) {
    if (Object.hasOwn(patch, "body") && existing.body !== patch.body) return false;
    const metadataPatch = patch.metadata || Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "body"));
    return Object.entries(metadataPatch).every(([key, value]) => canonicalJson(existing.metadata[key]) === canonicalJson(value));
  }

  async #withIdempotency(projectRoot, key, operation, input, execute, reconcile = null) {
    if (!key || input?.dryRun) return execute();
    const normalizedKey = String(key);
    if (normalizedKey.length < 8 || normalizedKey.length > 200) {
      throw new ProjectStoreError("INVALID_ARGUMENT", "Idempotency key must contain 8-200 characters");
    }
    const keyDigest = createHash("sha256").update(normalizedKey).digest("hex");
    const requestDigest = `sha256:${createHash("sha256").update(canonicalJson({ operation, input })).digest("hex")}`;
    const directory = path.join(projectRoot, "activity", "idempotency");
    await this.#ensureContainedDirectory(projectRoot, projectRoot, "activity/idempotency");
    const recordPath = path.join(directory, `${keyDigest}.json`);
    try {
      const record = JSON.parse(await this.#readBoundedFile(recordPath));
      if (record.operation !== operation || record.requestDigest !== requestDigest) {
        throw new ProjectStoreError("IDEMPOTENCY_CONFLICT", "Idempotency key was already used for a different mutation", { operation: record.operation });
      }
      if (record.state === "completed" || record.result) return { ...record.result, idempotentReplay: true };
      const recovered = reconcile ? await reconcile() : null;
      if (recovered) {
        const completed = { ...record, state: "completed", completedAt: new Date().toISOString(), result: recovered };
        await writeAtomic(recordPath, `${JSON.stringify(completed)}\n`, { mode: 0o600 });
        return { ...recovered, idempotentReplay: true, recoveredFromPending: true };
      }
    } catch (error) {
      if (error instanceof ProjectStoreError) throw error;
      if (error.code !== "ENOENT") throw error;
    }
    const pending = { schemaVersion: 1, state: "pending", operation, requestDigest, startedAt: new Date().toISOString() };
    await writeAtomic(recordPath, `${JSON.stringify(pending)}\n`, { mode: 0o600 });
    const result = await execute();
    await this.failureInjector?.({ phase: "after-mutation-before-idempotency-complete", operation, projectRoot });
    await writeAtomic(recordPath, `${JSON.stringify({ ...pending, state: "completed", completedAt: new Date().toISOString(), result })}\n`, { mode: 0o600 });
    return result;
  }

  async #withRepositoryLock(projectId, operation) {
    const queueKey = path.join(this.dataRoot, `.lock-${projectId}`);
    return withFileLock(queueKey, async () => {
      await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
      const lockPath = path.join(this.runtimeRoot, `${projectId}.lock`);
      const deadline = Date.now() + this.lockTimeoutMs;
      const nonce = randomUUID();
      while (true) {
        try {
          await mkdir(lockPath, { mode: 0o700 });
          const owner = await open(path.join(lockPath, "owner.json"), "wx", 0o600);
          try { await owner.writeFile(JSON.stringify({ pid: process.pid, created: new Date().toISOString(), nonce })); } finally { await owner.close(); }
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          try {
            const info = await stat(lockPath);
            if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
              await rm(lockPath, { recursive: true, force: true });
              continue;
            }
          } catch (statError) {
            if (statError.code === "ENOENT") continue;
            throw statError;
          }
          if (Date.now() >= deadline) throw new ProjectStoreError("PROJECT_LOCKED", `Project ${projectId} is busy`);
          await delay(20 + Math.floor(Math.random() * 30));
        }
      }
      const heartbeat = setInterval(() => {
        const now = new Date();
        utimes(lockPath, now, now).catch(() => {});
      }, Math.floor(LOCK_STALE_MS / 3));
      heartbeat.unref?.();
      try {
        return await operation();
      } finally {
        clearInterval(heartbeat);
        try {
          const owner = JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8"));
          if (owner.nonce === nonce) await rm(lockPath, { recursive: true, force: true });
        } catch (error) {
          if (error.code !== "ENOENT") this.log.warn("Could not release Projects repository lock", { projectId, error: error.message });
        }
      }
    });
  }
}
