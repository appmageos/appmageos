import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { ProjectStoreError, ProjectWorkspaceStore } from "../projects/ProjectWorkspaceStore.js";
import { SystemProjectDocumentSource } from "../projects/SystemProjectDocumentSource.js";
import { PROJECT_PUBLIC_SCHEMAS } from "../projects/ProjectSchemas.js";
import { buildSchemaCatalog } from "../shared/SchemaCatalog.js";

/**
 * Single domain boundary for Projects persistence.
 *
 * RPC, CLI, Assistant, and UI adapters use this service rather than parallel
 * stores. Third-party same-user agents with filesystem tools may edit ordinary
 * project files directly; this service remains the coordination boundary.
 */
export default class ProjectWorkspaceService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.store = new ProjectWorkspaceStore(config.storage || {});
    this.systemDocuments = new SystemProjectDocumentSource(appServer, config.systemDocuments || {});
    this.workspaceWatchers = new Map();
    this.watcherRefresh = Promise.resolve();
  }

  async initialize() {
    await this.store.ensureDefaultProject();
    await this.refreshWorkspaceWatchers();
  }

  async destroy() {
    const watchers = [...this.workspaceWatchers.values()];
    this.workspaceWatchers.clear();
    await Promise.allSettled(watchers.map(watcher => watcher.close()));
  }

  static capabilities() {
    return { reloadable: false };
  }

  capabilities() {
    return {
      schemaVersion: 1,
      storage: "markdown-yaml",
      authoritativeDatabase: false,
      managedWorkspaces: true,
      defaultWorkspace: { ensured: true, id: "default" },
      registeredWorkspaces: true,
      associatedFolders: { read: true, write: true, copied: false, maximumPerProject: 100 },
      crossProjectReferences: { format: "project:<project>/<type>/<id>", enforcedLocation: false },
      tasks: { read: true, write: true, search: "lexical", revisions: true, dryRun: true, claims: true, dependencies: true, comments: true, archive: true },
      documents: { read: true, write: true, search: "lexical", revisions: true, sources: ["system", "user"], systemReadOnly: true },
      sourceInspection: { declaredRootsOnly: true, read: "bounded", search: "bounded-literal", followsSymlinks: false },
      milestones: { read: true, write: true, revisions: true },
      procedures: { read: true, write: true, validate: true, execute: false },
      workflows: { deprecatedAliasFor: "procedures", read: true, execute: false },
      attachments: { read: true, write: true, remove: true, digestVerified: true, maximumBytes: this.store.maxAttachmentBytes },
      activity: true,
      watchers: { filesystem: true, event: "projects:changed", automatic: true },
      semanticSearch: false,
      mcp: false
    };
  }

  schemas(name) { return buildSchemaCatalog(PROJECT_PUBLIC_SCHEMAS, name); }
  listSources() { return this.systemDocuments.listSources(); }
  locateSource(reference) { return this.systemDocuments.locateSource(reference); }
  readSource(rootId, relativePath, options) { return this.systemDocuments.readSource(rootId, relativePath, options); }
  searchSources(query, options) { return this.systemDocuments.searchSources(query, options); }

  async context() {
    const workspaces = await this.listWorkspaces();
    return {
      schemaVersion: 1,
      activeProject: workspaces.activeProject,
      activeWorkspace: workspaces.projects.find(project => project.id === workspaces.activeProject) || null,
      workspaceCount: workspaces.projects.length,
      documentSources: ["system", "user"]
    };
  }

  /** options.activate: false keeps the active project (a creation's own project should not become it). */
  async createManagedProject(input, options = {}) {
    const result = await this.store.createManagedProject(input, options);
    await this.refreshWorkspaceWatchers();
    return result;
  }
  async registerWorkspace(input, options) {
    const result = await this.store.registerWorkspace(input, options);
    if (!options?.dryRun) await this.refreshWorkspaceWatchers();
    return result;
  }
  /** Out of the index only; the caller moves the files (CreationService.deleteProject: to the Trash). */
  async removeWorkspace(projectId) {
    const result = await this.store.removeWorkspace(projectId);
    await this.refreshWorkspaceWatchers();
    return result;
  }
  /** A managed project folder back in the data root (restored from the Trash) registered again. */
  async adoptManagedProject(projectId, options) {
    const result = await this.store.adoptManagedProject(projectId, options);
    await this.refreshWorkspaceWatchers();
    return result;
  }
  listWorkspaces() { return this.store.listWorkspaces(); }
  activateWorkspace(projectId) { return this.store.activateWorkspace(projectId); }
  associateFolder(projectId, input) { return this.store.associateFolder(projectId, input); }
  listAssociatedFolders(projectId) { return this.store.listAssociatedFolders(projectId); }
  removeAssociatedFolder(projectId, folderId) { return this.store.removeAssociatedFolder(projectId, folderId); }
  resolveReference(projectId, reference) { return this.store.resolveReference(projectId, reference); }
  watchWorkspace(projectId, onChange, options) { return this.store.watchWorkspace(projectId, onChange, options); }
  listTasks(projectId, options) { return this.store.listTasks(projectId, options); }
  async pageTasks(projectId, options = {}) {
    return this.page(await this.store.listTasks(projectId, options), options, `tasks:${projectId}`, item => item.metadata.id);
  }
  /**
   * The tasks of every project, each with its projectId. "What am I working on?" and "the
   * invoice task" name no project; taskList refused them for a missing projectId (2026-12-07 test laptop).
   */
  async allTasks(options = {}) {
    const { projects } = await this.store.listWorkspaces();
    const lists = await Promise.all(projects.map(async project => {
      try {
        return (await this.store.listTasks(project.id, options)).map(task => ({ ...task, projectId: project.id }));
      } catch (error) {
        this.log.warn("Projects: could not list a project's tasks", { projectId: project.id, error: error.message });
        return [];
      }
    }));
    return lists.flat();
  }
  async pageAllTasks(options = {}) {
    return this.page(await this.allTasks(options), options, "tasks:*", item => `${item.projectId}/${item.metadata.id}`);
  }
  async searchAllTasks(query, options = {}) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    if (!needle) throw new ProjectStoreError("INVALID_ARGUMENT", "Search query cannot be empty");
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    return (await this.allTasks(options)).filter(task => `${task.metadata.title}\n${task.body}`.toLocaleLowerCase().includes(needle)).slice(0, limit);
  }
  readTask(projectId, taskId) { return this.store.readTask(projectId, taskId); }
  createTask(projectId, input, options) { return this.store.createTask(projectId, input, options); }
  updateTask(projectId, taskId, patch, options) { return this.store.updateTask(projectId, taskId, patch, options); }
  moveTask(projectId, taskId, status, options) { return this.store.moveTask(projectId, taskId, status, options); }
  claimTask(projectId, taskId, actor, options) { return this.store.claimTask(projectId, taskId, actor, options); }
  releaseTask(projectId, taskId, actor, options) { return this.store.releaseTask(projectId, taskId, actor, options); }
  archiveTask(projectId, taskId, options) { return this.store.archiveTask(projectId, taskId, options); }
  addTaskComment(projectId, taskId, input, options) { return this.store.addTaskComment(projectId, taskId, input, options); }
  readTaskComment(projectId, taskId, commentId) { return this.store.readTaskComment(projectId, taskId, commentId); }
  listTaskComments(projectId, taskId) { return this.store.listTaskComments(projectId, taskId); }
  async pageTaskComments(projectId, taskId, options = {}) {
    return this.page(await this.store.listTaskComments(projectId, taskId), options, `comments:${projectId}:${taskId}`, item => item.metadata.id);
  }
  addAttachment(projectId, input, options) { return this.store.addAttachment(projectId, input, options); }
  readAttachment(projectId, attachmentId, options) { return this.store.readAttachment(projectId, attachmentId, options); }
  listAttachments(projectId) { return this.store.listAttachments(projectId); }
  async pageAttachments(projectId, options = {}) {
    return this.page(await this.store.listAttachments(projectId), options, `attachments:${projectId}`, item => item.metadata.id);
  }
  removeAttachment(projectId, attachmentId, options) { return this.store.removeAttachment(projectId, attachmentId, options); }
  searchTasks(projectId, query, options) { return this.store.searchTasks(projectId, query, options); }
  async createDocument(projectId, input, options) {
    this.assertMutableDocument(input.id);
    // No id given: the store makes one from the title. Passing id "" here failed every such create
    // with "invalid document ID format" (2026-12-06, the Assistant's "start a project document").
    const id = input.id === undefined || input.id === null || input.id === "" ? undefined : this.userDocumentId(input.id);
    return this.asUserDocument(await this.store.createDocument(projectId, { ...input, ...(id === undefined ? {} : { id }) }, options));
  }
  readDocument(projectId, documentId) {
    return String(documentId).startsWith("system:")
      ? this.systemDocuments.read(documentId)
      : this.store.readDocument(projectId, this.userDocumentId(documentId)).then(document => this.asUserDocument(document));
  }
  async listDocuments(projectId, options = {}) {
    const source = options.source || "all";
    const documents = [];
    if (source === "all" || source === "system") documents.push(...await this.systemDocuments.list());
    if (source === "all" || source === "user") documents.push(...(await this.store.listDocuments(projectId)).map(document => this.asUserDocument(document)));
    if (!["all", "system", "user"].includes(source)) throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown document source: ${source}`);
    return documents.sort((a, b) => a.metadata.id.localeCompare(b.metadata.id));
  }
  async pageDocuments(projectId, options = {}) {
    return this.page(await this.listDocuments(projectId, options), options, `documents:${projectId}:${options.source || "all"}`, item => item.metadata.id);
  }
  async updateDocument(projectId, documentId, patch, options) {
    this.assertMutableDocument(documentId);
    return this.asUserDocument(await this.store.updateDocument(projectId, this.userDocumentId(documentId), patch, options));
  }
  async searchDocuments(projectId, query, options = {}) {
    const source = options.source || "all";
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
    const results = [];
    if (source === "all" || source === "system") results.push(...await this.systemDocuments.search(query, { limit }));
    if (source === "all" || source === "user") results.push(...(await this.store.searchDocuments(projectId, query, { limit })).map(document => this.asUserDocument(document)));
    if (!["all", "system", "user"].includes(source)) throw new ProjectStoreError("INVALID_ARGUMENT", `Unknown document source: ${source}`);
    return results.slice(0, limit);
  }
  listActivity(projectId, options) { return this.store.listActivity(projectId, options); }
  async pageActivity(projectId, options = {}) {
    const records = await this.store.listActivity(projectId, { limit: 500 });
    return this.page(records, options, `activity:${projectId}`, item => `${item.timestamp}:${item.id}`, { descending: true, maximumLimit: 200 });
  }
  createMilestone(projectId, input, options) { return this.store.createMilestone(projectId, input, options); }
  readMilestone(projectId, milestoneId) { return this.store.readMilestone(projectId, milestoneId); }
  listMilestones(projectId) { return this.store.listMilestones(projectId); }
  async pageMilestones(projectId, options = {}) {
    return this.page(await this.store.listMilestones(projectId), options, `milestones:${projectId}`, item => item.metadata.id);
  }
  updateMilestone(projectId, milestoneId, patch, options) { return this.store.updateMilestone(projectId, milestoneId, patch, options); }
  createWorkflow(projectId, input, options) { return this.store.createWorkflow(projectId, input, options); }
  readWorkflow(projectId, workflowId) { return this.store.readWorkflow(projectId, workflowId); }
  listWorkflows(projectId) { return this.store.listWorkflows(projectId); }
  async pageWorkflows(projectId, options = {}) {
    return this.page(await this.store.listWorkflows(projectId), options, `workflows:${projectId}`, item => item.metadata.id);
  }
  updateWorkflow(projectId, workflowId, patch, options) { return this.store.updateWorkflow(projectId, workflowId, patch, options); }
  createProcedure(projectId, input, options) { return this.store.createProcedure(projectId, input, options); }
  readProcedure(projectId, procedureId) { return this.store.readProcedure(projectId, procedureId); }
  listProcedures(projectId) { return this.store.listProcedures(projectId); }
  async pageProcedures(projectId, options = {}) {
    return this.page(await this.store.listProcedures(projectId), options, `procedures:${projectId}`, item => item.metadata.id);
  }
  updateProcedure(projectId, procedureId, patch, options) { return this.store.updateProcedure(projectId, procedureId, patch, options); }
  doctor(projectId) { return this.store.doctor(projectId); }

  async refreshWorkspaceWatchers() {
    this.watcherRefresh = this.watcherRefresh.then(async () => {
      const { projects } = await this.store.listWorkspaces();
      const expected = new Set(projects.map(project => project.id));
      for (const [projectId, watcher] of this.workspaceWatchers) {
        if (expected.has(projectId)) continue;
        await watcher.close();
        this.workspaceWatchers.delete(projectId);
      }
      for (const project of projects) {
        if (this.workspaceWatchers.has(project.id)) continue;
        try {
          const watcher = await this.store.watchWorkspace(project.id, event => this.publishWorkspaceChange(event));
          this.workspaceWatchers.set(project.id, watcher);
        } catch (error) {
          this.log.warn("Could not watch Projects workspace", { projectId: project.id, error: error.message });
        }
      }
      return { watchedProjectIds: [...this.workspaceWatchers.keys()].sort() };
    });
    return this.watcherRefresh;
  }

  publishWorkspaceChange(event) {
    // Searches keep a name list and rebuild it only when this moves.
    this.changeCount = (this.changeCount || 0) + 1;
    this.appServer?.io?.emit("projects:changed", event);
    this.appServer?.eventManager?.emit?.("projects:changed", event);
  }

  assertMutableDocument(reference) {
    if (String(reference || "").startsWith("system:")) throw new ProjectStoreError("READ_ONLY_SOURCE", "System documents are immutable");
  }

  userDocumentId(reference) {
    return String(reference || "").replace(/^user:/u, "");
  }

  asUserDocument(document) {
    return { ...document, metadata: { ...document.metadata, id: `user:${document.metadata.id}` }, source: "user", readOnly: false };
  }

  page(items, options, scope, keyOf, settings = {}) {
    const maximumLimit = settings.maximumLimit || 100;
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), maximumLimit);
    const sorted = [...items].sort((left, right) => {
      const comparison = String(keyOf(left)).localeCompare(String(keyOf(right)));
      return settings.descending ? -comparison : comparison;
    });
    let after = null;
    if (options.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(String(options.cursor), "base64url").toString("utf8"));
        if (decoded.v !== 1 || decoded.scope !== scope || typeof decoded.after !== "string") throw new Error("cursor fields");
        after = decoded.after;
      } catch {
        throw new ProjectStoreError("INVALID_CURSOR", "Pagination cursor is invalid for this collection");
      }
    }
    const start = after === null ? 0 : sorted.findIndex(item => {
      const comparison = String(keyOf(item)).localeCompare(after);
      return settings.descending ? comparison < 0 : comparison > 0;
    });
    const offset = start < 0 ? sorted.length : start;
    const pageItems = sorted.slice(offset, offset + limit);
    const hasMore = offset + pageItems.length < sorted.length;
    const nextCursor = hasMore && pageItems.length > 0
      ? Buffer.from(JSON.stringify({ v: 1, scope, after: String(keyOf(pageItems.at(-1))) }), "utf8").toString("base64url")
      : null;
    return { items: pageItems, nextCursor, total: sorted.length, limit };
  }
}
