import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const ProjectId = z.string().min(1).max(128);
// The person's own to-do list. A task, document or milestone with no project named goes
// there, never to whichever project was active: making a theme activated its creation project, and
// "put order printer ink on my to-do list" landed in it (2026-12-07 test laptop, g.proj.add5).
const DEFAULT_PROJECT = "default";
const EntityId = z.string().min(1).max(128);
const DocumentId = z.string().min(1).max(500);
const MutationOptions = z.object({
  ifMatch: z.string().max(80).optional(),
  dryRun: z.boolean().optional(),
  actor: z.string().min(1).max(160).optional(),
  idempotencyKey: z.string().min(8).max(200).optional()
}).passthrough();
const EntityInput = z.record(z.unknown());
const CommentInput = z.object({ body: z.string().min(1).max(20000), id: EntityId.optional(), author: z.string().min(1).max(160).optional() }).strict();
const PageOptions = z.object({ cursor: z.string().max(2000).optional(), limit: z.number().int().positive().max(200).optional() });
const AttachmentInput = z.object({
  id: EntityId,
  filename: z.string().min(1).max(240),
  mediaType: z.string().min(3).max(160),
  contentBase64: z.string().max(12 * 1024 * 1024),
  digest: z.string().optional(),
  author: z.string().min(1).max(160).optional(),
  description: z.string().max(1000).optional()
}).strict();
const SourceRootId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
const SourcePath = z.string().min(1).max(1000);

export default class ProjectsRpc extends BaseRpc {
  static agentScope = "global";

  async service() { return this.appServer.getService("ProjectWorkspaceService"); }

  async envelope(operation, callback) {
    try {
      return { schemaVersion: 1, ok: true, operation, data: await callback(), warnings: [] };
    } catch (error) {
      return {
        schemaVersion: 1,
        ok: false,
        operation,
        warnings: [],
        error: {
          code: error.code || "PROJECTS_OPERATION_FAILED",
          message: error.message,
          ...(error.details ? { details: error.details } : {})
        }
      };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report implemented Projects capabilities.", schema: z.object({}).optional() })
  capabilities() { return this.envelope("projects.capabilities", async () => (await this.service()).capabilities()); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Return machine-readable JSON Schema 2020-12 contracts.", schema: z.object({ name: z.string().optional() }).optional() })
  schemas({ name } = {}) { return this.envelope("projects.schemas", async () => (await this.service()).schemas(name)); }

  @rpcMethod({ permission: "system-only", intents: ["which project am I in", "current project"], risk: "read", description: "Return the active per-user Projects context.", schema: z.object({}).optional() })
  context() { return this.envelope("projects.context", async () => (await this.service()).context()); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List immutable-manifest-declared installed source roots and availability.", schema: z.object({}).optional() })
  sourceList() { return this.envelope("projects.source.list", async () => (await this.service()).listSources()); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Locate source references declared for one immutable agent guide.", schema: z.object({ reference: DocumentId }) })
  sourceLocate({ reference }) { return this.envelope("projects.source.locate", async () => (await this.service()).locateSource(reference)); }

  @rpcMethod({ risk: "read", paths: { path: "none" }, permission: "system-only", description: "Read at most 200 lines from a file below a declared source root.", schema: z.object({ rootId: SourceRootId, path: SourcePath, options: z.object({ startLine: z.number().int().positive().optional(), lineCount: z.number().int().positive().max(200).optional() }).optional() }) })
  sourceRead({ rootId, path, options }) { return this.envelope("projects.source.read", async () => (await this.service()).readSource(rootId, path, options)); }

  @rpcMethod({ risk: "read", paths: { "options.root": "none", "options.path": "none" }, permission: "system-only", description: "Run a bounded literal search below immutable-manifest-declared source roots.", schema: z.object({ query: z.string().min(2).max(160), options: z.object({ root: SourceRootId.optional(), path: SourcePath.optional(), limit: z.number().int().positive().max(100).optional() }).optional() }) })
  sourceSearch({ query, options }) { return this.envelope("projects.source.search", async () => (await this.service()).searchSources(query, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["which projects do I have", "what projects do I have", "list my projects"], description: "List registered Projects workspaces.", schema: z.object({}).optional() })
  workspaceList() { return this.envelope("projects.workspace.list", async () => (await this.service()).listWorkspaces()); }

  @rpcMethod({ destinations: { input: "fetch" }, permission: "system-only", check: "ProjectsRpc.workspaceList", description: "Create a managed per-user Projects workspace.", schema: z.object({ input: EntityInput }) })
  workspaceCreate({ input }) { return this.envelope("projects.workspace.create", async () => (await this.service()).createManagedProject(input)); }

  @rpcMethod({ destinations: { input: "fetch" }, permission: "system-only", check: "ProjectsRpc.workspaceList", description: "Register an existing source workspace.", schema: z.object({ input: EntityInput, options: MutationOptions.optional() }) })
  workspaceRegister({ input, options }) { return this.envelope("projects.workspace.register", async () => (await this.service()).registerWorkspace(input, options)); }

  @rpcMethod({ permission: "system-only", check: "ProjectsRpc.workspaceList", description: "Activate a registered Projects workspace.", schema: z.object({ projectId: ProjectId }) })
  workspaceActivate({ projectId }) { return this.envelope("projects.workspace.activate", async () => (await this.service()).activateWorkspace(projectId)); }

  @rpcMethod({ paths: { "input.path": "read" }, permission: "system-only", intents: ["link my folder to the project", "add a folder to this project"], check: "ProjectsRpc.folderList", risk: "local-write", description: "Associate an existing user-accessible folder with a project without copying it.", schema: z.object({ projectId: ProjectId, input: z.object({ id: EntityId, label: z.string().min(1).max(240).optional(), path: z.string().min(1).max(4096), purpose: z.string().max(1000).optional(), access: z.enum(["read-only", "read-write"]).optional() }) }) })
  folderAssociate({ projectId, input }) { return this.envelope("projects.folder.associate", async () => (await this.service()).associateFolder(projectId, input)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List folders associated with a project.", schema: z.object({ projectId: ProjectId }) })
  folderList({ projectId }) { return this.envelope("projects.folder.list", async () => (await this.service()).listAssociatedFolders(projectId)); }

  @rpcMethod({ permission: "system-only", check: "ProjectsRpc.folderList", description: "Remove a folder association without deleting the folder or its contents.", schema: z.object({ projectId: ProjectId, folderId: EntityId }) })
  folderRemove({ projectId, folderId }) { return this.envelope("projects.folder.remove", async () => (await this.service()).removeAssociatedFolder(projectId, folderId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Resolve a stable cross-project or associated-folder reference without reading file contents.", schema: z.object({ projectId: ProjectId, reference: z.string().min(1).max(1000) }) })
  referenceResolve({ projectId, reference }) { return this.envelope("projects.reference.resolve", async () => (await this.service()).resolveReference(projectId, reference)); }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["what is on my task list", "my to-do list", "what am I working on", "which tasks are done", "list my tasks"], description: "List a bounded page of active tasks (each with its projectId); archived tasks are opt-in. Without projectId: the tasks of every project, the person's to-do list (project default) among them.", schema: z.object({ projectId: ProjectId.optional(), options: PageOptions.extend({ status: z.string().optional(), includeArchived: z.boolean().optional() }).optional() }) })
  taskList({ projectId, options } = {}) {
    return this.envelope("projects.task.list", async () => (projectId ? (await this.service()).pageTasks(projectId, options) : (await this.service()).pageAllTasks(options)));
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read one task and its content revision.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId }) })
  taskRead({ projectId = DEFAULT_PROJECT, taskId }) { return this.envelope("projects.task.read", async () => (await this.service()).readTask(projectId, taskId)); }

  @rpcMethod({ destinations: { input: "none" }, permission: "system-only", intents: ["add a task", "new task", "put it on my to-do list", "add it to my to-do list", "add it to my task list", "add a high priority task"], check: "ProjectsRpc.taskList", description: "Create a task: input {title, body?, status?, priority?, tags?, milestone?}. Without projectId it goes on the person's own to-do list (project default); give projectId only for a project they name. id is optional (made from the title); status is a board lane (backlog, in-progress, done; default backlog). Returns the task with its id.", schema: z.object({ projectId: ProjectId.optional(), input: EntityInput, options: MutationOptions.optional() }) })
  taskCreate({ projectId = DEFAULT_PROJECT, input, options }) { return this.envelope("projects.task.create", async () => (await this.service()).createTask(projectId, input, options)); }

  @rpcMethod({ destinations: { patch: "none" }, permission: "system-only", intents: ["rename the task", "make the task high priority", "change the task"], check: "ProjectsRpc.taskList", description: "Update a task with an optional revision guard.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, patch: EntityInput, options: MutationOptions.optional() }) })
  taskUpdate({ projectId = DEFAULT_PROJECT, taskId, patch, options }) { return this.envelope("projects.task.update", async () => (await this.service()).updateTask(projectId, taskId, patch, options)); }

  @rpcMethod({ permission: "system-only", intents: ["mark the task as done", "move the task to in progress", "start working on the task", "I am starting on the task", "finish the task", "I finished the task", "the task is complete", "the task is done"], check: "ProjectsRpc.taskList", description: "Move a task between board lanes: backlog, in-progress or done (to do / doing / finished also work).", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, status: z.string(), options: MutationOptions.optional() }) })
  taskMove({ projectId = DEFAULT_PROJECT, taskId, status, options }) { return this.envelope("projects.task.move", async () => (await this.service()).moveTask(projectId, taskId, status, options)); }

  @rpcMethod({ permission: "system-only", check: "ProjectsRpc.taskList", description: "Exclusively claim an unclaimed task for an actor.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, actor: z.string().min(1).max(160), options: MutationOptions.optional() }) })
  taskClaim({ projectId = DEFAULT_PROJECT, taskId, actor, options }) { return this.envelope("projects.task.claim", async () => (await this.service()).claimTask(projectId, taskId, actor, options)); }

  @rpcMethod({ permission: "system-only", check: "ProjectsRpc.taskList", description: "Release a task claim owned by the same actor.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, actor: z.string().min(1).max(160), options: MutationOptions.optional() }) })
  taskRelease({ projectId = DEFAULT_PROJECT, taskId, actor, options }) { return this.envelope("projects.task.release", async () => (await this.service()).releaseTask(projectId, taskId, actor, options)); }

  @rpcMethod({ permission: "system-only", intents: ["archive the task", "hide the finished task"], check: "ProjectsRpc.taskList", description: "Archive a task without deleting its Markdown record.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, options: MutationOptions.optional() }) })
  taskArchive({ projectId = DEFAULT_PROJECT, taskId, options }) { return this.envelope("projects.task.archive", async () => (await this.service()).archiveTask(projectId, taskId, options)); }

  // The comment's text is `body`; anything else is refused rather than saved as an
  // empty comment with a stray field (an agent sent {content} and got "ok" for a blank note).
  @rpcMethod({ destinations: { "input.body": "none" }, permission: "system-only", intents: ["add a note to the task", "comment on the task"], check: "ProjectsRpc.taskCommentList", description: "Append an immutable Markdown comment to a task: input {body} (the text; id and author are filled in).", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, input: CommentInput, options: MutationOptions.optional() }) })
  taskCommentAdd({ projectId = DEFAULT_PROJECT, taskId, input, options }) {
    const comment = { ...input, id: input.id || `comment-${Date.now().toString(36)}`, author: input.author || process.env.USER || "user" };
    return this.envelope("projects.task.comment.add", async () => (await this.service()).addTaskComment(projectId, taskId, comment, options));
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "List a bounded page of append-only task comments.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, options: PageOptions.optional() }) })
  taskCommentList({ projectId = DEFAULT_PROJECT, taskId, options }) { return this.envelope("projects.task.comment.list", async () => (await this.service()).pageTaskComments(projectId, taskId, options)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Read one task comment.", schema: z.object({ projectId: ProjectId.optional(), taskId: EntityId, commentId: EntityId }) })
  taskCommentRead({ projectId = DEFAULT_PROJECT, taskId, commentId }) { return this.envelope("projects.task.comment.read", async () => (await this.service()).readTaskComment(projectId, taskId, commentId)); }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["find my task", "the task about"], description: "Lexically search tasks by words in their title or text; without projectId, in every project (each result has its projectId).", schema: z.object({ projectId: ProjectId.optional(), query: z.string().min(1), options: z.object({ status: z.string().optional(), limit: z.number().int().positive().max(100).optional() }).optional() }) })
  taskSearch({ projectId, query, options }) {
    return this.envelope("projects.task.search", async () => (projectId ? (await this.service()).searchTasks(projectId, query, options) : (await this.service()).searchAllTasks(query, options)));
  }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["my project documents", "list my notes", "which project notes do I have"], description: "List a bounded page of user and immutable system documents.", schema: z.object({ projectId: ProjectId.optional(), options: PageOptions.extend({ source: z.enum(["all", "system", "user"]).optional() }).optional() }) })
  documentList({ projectId = DEFAULT_PROJECT, options }) { return this.envelope("projects.document.list", async () => (await this.service()).pageDocuments(projectId, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["what does my document say", "read my project note"], description: "Read one project document.", schema: z.object({ projectId: ProjectId.optional(), documentId: DocumentId }) })
  documentRead({ projectId = DEFAULT_PROJECT, documentId }) { return this.envelope("projects.document.read", async () => (await this.service()).readDocument(projectId, documentId)); }

  @rpcMethod({ destinations: { input: "none" }, permission: "system-only", intents: ["start a project document", "make a new doc in my project", "write a project note"], check: "ProjectsRpc.documentList", description: "Create a project document (a note, plan or write-up kept with the project): input {title, body (Markdown), tags?}. Without projectId it goes in the person's own list (project default); give projectId only for a project they name. id is optional (made from the title).", schema: z.object({ projectId: ProjectId.optional(), input: EntityInput, options: MutationOptions.optional() }) })
  documentCreate({ projectId = DEFAULT_PROJECT, input, options }) { return this.envelope("projects.document.create", async () => (await this.service()).createDocument(projectId, input, options)); }

  @rpcMethod({ destinations: { patch: "none" }, permission: "system-only", intents: ["add to my document", "update my project note"], check: "ProjectsRpc.documentList", description: "Update a project document.", schema: z.object({ projectId: ProjectId.optional(), documentId: DocumentId, patch: EntityInput, options: MutationOptions.optional() }) })
  documentUpdate({ projectId = DEFAULT_PROJECT, documentId, patch, options }) { return this.envelope("projects.document.update", async () => (await this.service()).updateDocument(projectId, documentId, patch, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Lexically search user and immutable system documents.", schema: z.object({ projectId: ProjectId.optional(), query: z.string().min(1), options: z.object({ limit: z.number().int().positive().max(100).optional(), source: z.enum(["all", "system", "user"]).optional() }).optional() }) })
  documentSearch({ projectId = DEFAULT_PROJECT, query, options }) { return this.envelope("projects.document.search", async () => (await this.service()).searchDocuments(projectId, query, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List a bounded page of project milestones.", schema: z.object({ projectId: ProjectId.optional(), options: PageOptions.optional() }) })
  milestoneList({ projectId = DEFAULT_PROJECT, options }) { return this.envelope("projects.milestone.list", async () => (await this.service()).pageMilestones(projectId, options)); }

  @rpcMethod({ destinations: { input: "none" }, permission: "system-only", intents: ["set up a milestone", "add a milestone", "new milestone"], check: "ProjectsRpc.milestoneList", description: "Create a project milestone: input {title, body?}. Without projectId it goes in the person's own list (project default); give projectId only for a project they name in this request, not one a [Named here] line shows a same-named item in.", schema: z.object({ projectId: ProjectId.optional(), input: EntityInput, options: MutationOptions.optional() }) })
  milestoneCreate({ projectId = DEFAULT_PROJECT, input, options }) { return this.envelope("projects.milestone.create", async () => (await this.service()).createMilestone(projectId, input, options)); }

  @rpcMethod({ destinations: { patch: "none" }, permission: "system-only", check: "ProjectsRpc.milestoneList", description: "Update a project milestone.", schema: z.object({ projectId: ProjectId.optional(), milestoneId: EntityId, patch: EntityInput, options: MutationOptions.optional() }) })
  milestoneUpdate({ projectId = DEFAULT_PROJECT, milestoneId, patch, options }) { return this.envelope("projects.milestone.update", async () => (await this.service()).updateMilestone(projectId, milestoneId, patch, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List a bounded page of declarative project workflows.", schema: z.object({ projectId: ProjectId, options: PageOptions.optional() }) })
  workflowList({ projectId, options }) { return this.envelope("projects.workflow.list", async () => (await this.service()).pageWorkflows(projectId, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read and validate a declarative project workflow.", schema: z.object({ projectId: ProjectId, workflowId: EntityId }) })
  workflowRead({ projectId, workflowId }) { return this.envelope("projects.workflow.read", async () => (await this.service()).readWorkflow(projectId, workflowId)); }

  @rpcMethod({ destinations: { input: "fetch" }, permission: "system-only", check: "ProjectsRpc.workflowList", description: "Create a declarative project workflow; it is never executed as code.", schema: z.object({ projectId: ProjectId, input: EntityInput, options: MutationOptions.optional() }) })
  workflowCreate({ projectId, input, options }) { return this.envelope("projects.workflow.create", async () => (await this.service()).createWorkflow(projectId, input, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List a bounded page of non-executable project procedures.", schema: z.object({ projectId: ProjectId, options: PageOptions.optional() }) })
  procedureList({ projectId, options }) { return this.envelope("projects.procedure.list", async () => (await this.service()).pageProcedures(projectId, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read and validate a non-executable project procedure.", schema: z.object({ projectId: ProjectId, procedureId: EntityId }) })
  procedureRead({ projectId, procedureId }) { return this.envelope("projects.procedure.read", async () => (await this.service()).readProcedure(projectId, procedureId)); }

  @rpcMethod({ destinations: { input: "none" }, permission: "system-only", check: "ProjectsRpc.procedureList", description: "Create a non-executable project procedure.", schema: z.object({ projectId: ProjectId, input: EntityInput, options: MutationOptions.optional() }) })
  procedureCreate({ projectId, input, options }) { return this.envelope("projects.procedure.create", async () => (await this.service()).createProcedure(projectId, input, options)); }

  @rpcMethod({ destinations: { patch: "none" }, permission: "system-only", check: "ProjectsRpc.procedureList", description: "Update a project procedure with an optional revision guard.", schema: z.object({ projectId: ProjectId, procedureId: EntityId, patch: EntityInput, options: MutationOptions.optional() }) })
  procedureUpdate({ projectId, procedureId, patch, options }) { return this.envelope("projects.procedure.update", async () => (await this.service()).updateProcedure(projectId, procedureId, patch, options)); }

  @rpcMethod({ paths: { "input.filename": "none" }, permission: "system-only", check: "ProjectsRpc.attachmentList", description: "Add a bounded digest-verified attachment from canonical base64.", schema: z.object({ projectId: ProjectId, input: AttachmentInput, options: MutationOptions.optional() }) })
  attachmentAdd({ projectId, input, options }) { return this.envelope("projects.attachment.add", async () => (await this.service()).addAttachment(projectId, input, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List a bounded page of verified attachment metadata.", schema: z.object({ projectId: ProjectId, options: PageOptions.optional() }) })
  attachmentList({ projectId, options }) { return this.envelope("projects.attachment.list", async () => (await this.service()).pageAttachments(projectId, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read attachment metadata and optionally canonical base64 content.", schema: z.object({ projectId: ProjectId, attachmentId: EntityId, options: z.object({ includeContent: z.boolean().optional() }).optional() }) })
  attachmentRead({ projectId, attachmentId, options }) { return this.envelope("projects.attachment.read", async () => (await this.service()).readAttachment(projectId, attachmentId, options)); }

  @rpcMethod({ permission: "system-only", check: "ProjectsRpc.attachmentList", description: "Remove one attachment directory with idempotent retry support.", schema: z.object({ projectId: ProjectId, attachmentId: EntityId, options: MutationOptions.optional() }) })
  attachmentRemove({ projectId, attachmentId, options }) { return this.envelope("projects.attachment.remove", async () => (await this.service()).removeAttachment(projectId, attachmentId, options)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "List a bounded page of project activity records.", schema: z.object({ projectId: ProjectId, options: PageOptions.optional() }) })
  activity({ projectId, options }) { return this.envelope("projects.activity", async () => (await this.service()).pageActivity(projectId, options)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Diagnose malformed or inconsistent project files.", schema: z.object({ projectId: ProjectId }) })
  doctor({ projectId }) { return this.envelope("projects.doctor", async () => (await this.service()).doctor(projectId)); }
}
