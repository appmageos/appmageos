// `projects`: file-backed Projects (tasks, documents, milestones, procedures, folders, attachments,
// installed source), one definition for os-cfg and the Assistant's `os` tool (CliGroup.js). Each
// command is one ProjectsRpc call (src/server/rpc/ProjectsRpc.js); `projects read` / `projects write`
// are the Assistant's own operation-named Projects tool (the active workspace, changes signed by
// the thread). The canonical contract: project/docs/architecture/specs/file-backed-projects-and-agent-knowledge-platform-architecture.md.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineCliGroup, defined, json, num, asksAgain, covered } from "./CliGroup.js";
import { PROJECTS_READ_OPERATIONS, PROJECTS_WRITE_OPERATIONS } from "../../tools/projects-operations.js";

const projectId = "Project id (projects workspace list; default is the person's own list)";
const fail = (message) => { throw Object.assign(new Error(message), { code: "INVALID_ARGS" }); };

// The options every change takes (ProjectsRpc MutationOptions), and how a page is asked for.
const mutation = [
  { flag: "--data <json>", description: "Additional frontmatter/patch fields as a JSON object", type: "json" },
  { flag: "--body-file <path>", description: "Read Markdown body from a file", path: "read" },
  { flag: "--if-match <revision>", description: "Reject mutation unless the current SHA-256 revision matches" },
  { flag: "--dry-run", description: "Validate and preview without writing" },
  { flag: "--actor <id>", description: "Audit actor identifier" },
  { flag: "--idempotency-key <key>", description: "Replay the same completed mutation safely after transport uncertainty" },
];
const page = (limit = "50") => [
  { flag: "--limit <count>", description: "Maximum records in this page", default: limit, type: "number" },
  { flag: "--cursor <cursor>", description: "Opaque nextCursor returned by the previous page" },
];
const pageOf = (a, fallback = 50) => defined({ limit: num(a.limit) ?? fallback, cursor: a.cursor });

/** The change's fields: --data merged over the given ones, the body from --body-file. */
async function data(a, ctx, defaults = {}) {
  const extra = json(a.data);
  if (extra !== undefined && (!extra || Array.isArray(extra) || typeof extra !== "object")) fail("--data must contain a JSON object");
  const out = { ...defaults, ...(extra || {}) };
  if (a.bodyFile) out.body = await readFile(ctx.path(a.bodyFile), "utf8");
  return out;
}

const guards = (a) => defined({ ifMatch: a.ifMatch, dryRun: a.dryRun ? true : undefined, actor: a.actor, idempotencyKey: a.idempotencyKey });

const obj = z.record(z.any());

export const PROJECTS_CLI = defineCliGroup({
  namespace: "projects",
  readAllowance: covered("reads the person's own projects, between edits of them"),
  rpcClass: "ProjectsRpc",
  description: "Projects: tasks, documents, milestones, procedures, folders, attachments and installed source",
  docs: "agent.projects",
  reference: "summary",
  subgroups: {
    source: "Inspect only immutable-manifest-declared installed source trees",
    workspace: "Create, register, list, and activate workspaces",
    folder: "Associate existing folders with a project without copying them",
    task: "Read and mutate project tasks",
    "task comment": "Append and inspect task comments",
    doc: "Read, write, and search project Markdown documents",
    milestone: "Manage project milestones",
    procedure: "Store and validate non-executable project procedures",
    workflow: "Deprecated compatibility alias for legacy workflow files",
    attachment: "Manage bounded digest-verified project attachments",
  },
  samples: { projectId: "default", taskId: "write-notes", title: "Write release notes", status: "backlog", documentId: "plan", milestoneId: "v1", procedureId: "release",
    workflowId: "release", attachmentId: "logo", file: "~/Pictures/logo.png", mediaType: "image/png", commentId: "c1", author: "me", claimant: "me", query: "release",
    id: "notes", root: "~/Projects/notes", folderId: "docs", path: "~/Documents/Notes", reference: "task:write-notes", topic: "agent.automation", rootId: "system-ui" },
  commands: {
    capabilities: { description: "What the Projects service implements", risk: "read", rpc: "capabilities", params: () => ({}) },
    schema: { description: "JSON Schema 2020-12 of the Projects records (one, or all)", risk: "read", args: ["[name]"], rpc: "schemas", params: (a) => defined({ name: a.name }) },
    context: { description: "The active workspace and how to work in it", risk: "read", rpc: "context", params: () => ({}) },
    commands: { description: "The os-cfg projects commands and their metadata", risk: "read",
      surface: "cli-only", reason: "Lists os-cfg's own command tree; in the os tool the same is `projects --help` and `caps projects`." },
    "source list": { description: "Installed source trees declared by the immutable manifest", risk: "read", rpc: "sourceList", params: () => ({}) },
    "source locate": { description: "Where a guide topic's source lives (root and entry points)", risk: "read", args: ["topic"], argDescriptions: { topic: "Topic id, e.g. agent.automation" },
      rpc: "sourceLocate", params: (a) => ({ reference: a.topic }) },
    "source read": {
      description: "Read lines of an installed source file (at most 200)", risk: "read", args: ["rootId", { name: "path", path: "none" }],
      options: [{ flag: "--start-line <line>", description: "First one-based line", default: "1", type: "number" }, { flag: "--line-count <count>", description: "Number of lines, maximum 200", default: "120", type: "number" }],
      rpc: "sourceRead", params: (a) => ({ rootId: a.rootId, path: a.path, options: { startLine: num(a.startLine) ?? 1, lineCount: num(a.lineCount) ?? 120 } }),
    },
    "source search": {
      description: "Search installed source for text", risk: "read", args: ["query"],
      options: [{ flag: "--root <rootId>", description: "Limit search to one declared root", path: "none" }, { flag: "--path <path>", path: "none", description: "Limit search to a directory below the root" },
        { flag: "--limit <count>", description: "Maximum matching lines", default: "20", type: "number" }],
      rpc: "sourceSearch", params: (a) => ({ query: a.query, options: defined({ root: a.root, path: a.path, limit: num(a.limit) ?? 20 }) }),
    },
    "workspace list": { description: "Projects workspaces and which is active", risk: "read", rpc: "workspaceList", params: () => ({}) },
    "workspace create": { allowance: asksAgain("chooses a folder the Assistant works in"),
      description: "Create a managed project workspace", risk: "local-write", args: ["id", "title"], options: mutation,
      rpc: "workspaceCreate", params: async (a, ctx) => ({ input: await data(a, ctx, { id: a.id, title: a.title }) }),
    },
    "workspace register": { allowance: asksAgain("chooses a folder the Assistant works in"),
      description: "Register an existing folder as a project workspace", risk: "local-write", args: ["id", { name: "root", path: "write" }],
      options: [...mutation, { flag: "--title <title>", description: "Display title" }, { flag: "--no-activate", description: "Register without making this workspace active" },
        { flag: "--replace", description: "Replace an existing registration with this ID" }],
      rpc: "workspaceRegister",
      params: async (a, ctx) => ({ input: await data(a, ctx, { id: a.id, root: ctx.path(a.root), title: a.title || a.id }),
        options: { ...guards(a), activate: a.activate !== false, replace: Boolean(a.replace) } }),
    },
    "workspace activate": { allowance: asksAgain("chooses a folder the Assistant works in"), description: "Make a registered workspace the active one", risk: "local-write", args: ["projectId"], argDescriptions: { projectId },
      rpc: "workspaceActivate", params: (a) => ({ projectId: a.projectId }) },
    "folder list": { description: "Folders associated with a project", risk: "read", args: ["projectId"], argDescriptions: { projectId }, rpc: "folderList", params: (a) => ({ projectId: a.projectId }) },
    "folder associate": { allowance: asksAgain("chooses a folder the Assistant works in"),
      description: "Associate an existing folder with a project without copying it", risk: "local-write", args: ["projectId", "folderId", { name: "path", path: "write" }], argDescriptions: { projectId },
      options: [{ flag: "--label <label>", description: "Human-readable folder label" }, { flag: "--purpose <purpose>", description: "Why this folder belongs to the project" },
        { flag: "--access <access>", description: "read-only or read-write", default: "read-write" }],
      rpc: "folderAssociate",
      params: (a, ctx) => ({ projectId: a.projectId, input: defined({ id: a.folderId, path: ctx.path(a.path), label: a.label || a.folderId, purpose: a.purpose, access: a.access || "read-write" }) }),
    },
    "folder remove": { description: "Remove a folder association (the folder and its files stay)", risk: "destructive", args: ["projectId", "folderId"], argDescriptions: { projectId },
      rpc: "folderRemove", params: (a) => ({ projectId: a.projectId, folderId: a.folderId }) },
    resolve: { description: "Resolve a typed project or associated-folder reference", risk: "read", args: ["projectId", "reference"], argDescriptions: { projectId },
      rpc: "referenceResolve", params: (a) => ({ projectId: a.projectId, reference: a.reference }) },
    "task list": {
      description: "A page of a project's tasks", risk: "read", args: ["projectId"], argDescriptions: { projectId },
      options: [{ flag: "--status <status>", description: "Only this board lane" }, { flag: "--include-archived", description: "Include archived tasks" }, ...page()],
      rpc: "taskList", params: (a) => ({ projectId: a.projectId, options: defined({ status: a.status, includeArchived: Boolean(a.includeArchived), ...pageOf(a) }) }),
    },
    "task show": { description: "One task and its revision", risk: "read", args: ["projectId", "taskId"], argDescriptions: { projectId }, rpc: "taskRead", params: (a) => ({ projectId: a.projectId, taskId: a.taskId }) },
    "task create": { allowance: covered("an edit of the person's own project records, made many times in a row"),
      description: "Create a task", risk: "local-write", args: ["projectId", "taskId", "title"], argDescriptions: { projectId },
      options: [{ flag: "--status <status>", description: "backlog, in-progress, or done", required: true }, ...mutation],
      rpc: "taskCreate", params: async (a, ctx) => ({ projectId: a.projectId, input: await data(a, ctx, { id: a.taskId, title: a.title, status: a.status }), options: guards(a) }),
    },
    "task update": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Update a task (--data fields, --body-file), with a revision guard", risk: "local-write", args: ["projectId", "taskId"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskUpdate", params: async (a, ctx) => ({ projectId: a.projectId, taskId: a.taskId, patch: await data(a, ctx), options: guards(a) }) },
    "task move": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Move a task to a board lane (backlog, in-progress, done)", risk: "local-write", args: ["projectId", "taskId", "status"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskMove", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, status: a.status, options: guards(a) }) },
    "task claim": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Claim an unclaimed task for one actor", risk: "local-write", args: ["projectId", "taskId", "claimant"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskClaim", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, actor: a.claimant, options: guards(a) }) },
    "task release": { allowance: asksAgain("takes a task out of its owner's hands or off the board"), description: "Release a task claim held by the same actor", risk: "local-write", args: ["projectId", "taskId", "claimant"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskRelease", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, actor: a.claimant, options: guards(a) }) },
    "task archive": { allowance: asksAgain("takes a task out of its owner's hands or off the board"), description: "Archive a task (its record is kept)", risk: "local-write", args: ["projectId", "taskId"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskArchive", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, options: guards(a) }) },
    "task comment add": { allowance: covered("an edit of the person's own project records, made many times in a row"),
      description: "Append a comment to a task (--data {\"body\": ...} or --body-file)", risk: "local-write", args: ["projectId", "taskId", "commentId", "author"], argDescriptions: { projectId }, options: mutation,
      rpc: "taskCommentAdd", params: async (a, ctx) => ({ projectId: a.projectId, taskId: a.taskId, input: await data(a, ctx, { id: a.commentId, author: a.author }), options: guards(a) }),
    },
    "task comment list": { description: "A page of a task's comments", risk: "read", args: ["projectId", "taskId"], argDescriptions: { projectId }, options: page(),
      rpc: "taskCommentList", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, options: pageOf(a) }) },
    "task comment show": { description: "One task comment", risk: "read", args: ["projectId", "taskId", "commentId"], argDescriptions: { projectId },
      rpc: "taskCommentRead", params: (a) => ({ projectId: a.projectId, taskId: a.taskId, commentId: a.commentId }) },
    "task search": {
      description: "Search a project's tasks by words", risk: "read", args: ["projectId", "query"], argDescriptions: { projectId },
      options: [{ flag: "--status <status>", description: "Only this board lane" }, { flag: "--limit <count>", description: "Maximum results", default: "20", type: "number" }],
      rpc: "taskSearch", params: (a) => ({ projectId: a.projectId, query: a.query, options: defined({ status: a.status, limit: num(a.limit) ?? 20 }) }),
    },
    "doc list": {
      description: "A page of a project's documents (user and system)", risk: "read", args: ["projectId"], argDescriptions: { projectId },
      options: [{ flag: "--source <source>", description: "all, system, or user", default: "all" }, ...page()],
      rpc: "documentList", params: (a) => ({ projectId: a.projectId, options: defined({ source: a.source || "all", ...pageOf(a) }) }),
    },
    "doc show": { description: "One project document", risk: "read", args: ["projectId", "documentId"], argDescriptions: { projectId }, rpc: "documentRead", params: (a) => ({ projectId: a.projectId, documentId: a.documentId }) },
    "doc create": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Create a project document (body from --body-file)", risk: "local-write", args: ["projectId", "documentId", "title"], argDescriptions: { projectId }, options: mutation,
      rpc: "documentCreate", params: async (a, ctx) => ({ projectId: a.projectId, input: await data(a, ctx, { id: a.documentId, title: a.title }), options: guards(a) }) },
    "doc update": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Update a project document, with a revision guard", risk: "local-write", args: ["projectId", "documentId"], argDescriptions: { projectId }, options: mutation,
      rpc: "documentUpdate", params: async (a, ctx) => ({ projectId: a.projectId, documentId: a.documentId, patch: await data(a, ctx), options: guards(a) }) },
    "doc search": {
      description: "Search a project's documents by words", risk: "read", args: ["projectId", "query"], argDescriptions: { projectId },
      options: [{ flag: "--source <source>", description: "all, system, or user", default: "all" }, { flag: "--limit <count>", description: "Maximum results", default: "20", type: "number" }],
      rpc: "documentSearch", params: (a) => ({ projectId: a.projectId, query: a.query, options: { limit: num(a.limit) ?? 20, source: a.source || "all" } }),
    },
    "milestone list": { description: "A page of a project's milestones", risk: "read", args: ["projectId"], argDescriptions: { projectId }, options: page(),
      rpc: "milestoneList", params: (a) => ({ projectId: a.projectId, options: pageOf(a) }) },
    "milestone create": { allowance: covered("an edit of the person's own project records, made many times in a row"),
      description: "Create a milestone", risk: "local-write", args: ["projectId", "milestoneId", "title"], argDescriptions: { projectId },
      options: [...mutation, { flag: "--status <status>", description: "planned, active, complete, or archived", default: "planned" }],
      rpc: "milestoneCreate", params: async (a, ctx) => ({ projectId: a.projectId, input: await data(a, ctx, { id: a.milestoneId, title: a.title, status: a.status || "planned" }), options: guards(a) }),
    },
    "milestone update": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Update a milestone", risk: "local-write", args: ["projectId", "milestoneId"], argDescriptions: { projectId }, options: mutation,
      rpc: "milestoneUpdate", params: async (a, ctx) => ({ projectId: a.projectId, milestoneId: a.milestoneId, patch: await data(a, ctx), options: guards(a) }) },
    "procedure list": { description: "A page of a project's procedures", risk: "read", args: ["projectId"], argDescriptions: { projectId }, options: page(),
      rpc: "procedureList", params: (a) => ({ projectId: a.projectId, options: pageOf(a) }) },
    "procedure show": { description: "One procedure", risk: "read", args: ["projectId", "procedureId"], argDescriptions: { projectId }, rpc: "procedureRead", params: (a) => ({ projectId: a.projectId, procedureId: a.procedureId }) },
    "procedure create": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Store a procedure (not executable)", risk: "local-write", args: ["projectId", "procedureId", "title"], argDescriptions: { projectId }, options: mutation,
      rpc: "procedureCreate", params: async (a, ctx) => ({ projectId: a.projectId, input: await data(a, ctx, { id: a.procedureId, title: a.title }), options: guards(a) }) },
    "procedure update": { allowance: covered("an edit of the person's own project records, made many times in a row"), description: "Update a procedure", risk: "local-write", args: ["projectId", "procedureId"], argDescriptions: { projectId }, options: mutation,
      rpc: "procedureUpdate", params: async (a, ctx) => ({ projectId: a.projectId, procedureId: a.procedureId, patch: await data(a, ctx), options: guards(a) }) },
    "workflow list": { description: "A page of a project's legacy workflow files", risk: "read", args: ["projectId"], argDescriptions: { projectId }, options: page(),
      rpc: "workflowList", params: (a) => ({ projectId: a.projectId, options: pageOf(a) }) },
    "workflow show": { description: "One legacy workflow file", risk: "read", args: ["projectId", "workflowId"], argDescriptions: { projectId }, rpc: "workflowRead", params: (a) => ({ projectId: a.projectId, workflowId: a.workflowId }) },
    "workflow create": { allowance: asksAgain("an old name for procedure create, kept for old scripts"), description: "Create a legacy workflow file (deprecated: use workflow create)", risk: "local-write", args: ["projectId", "workflowId", "title"], argDescriptions: { projectId }, options: mutation,
      rpc: "workflowCreate", params: async (a, ctx) => ({ projectId: a.projectId, input: await data(a, ctx, { id: a.workflowId, title: a.title }), options: guards(a) }) },
    "attachment add": { allowance: covered("copies a file of the person's into their own project"),
      description: "Attach a file to a project (bounded, digest-verified)", risk: "local-write", args: ["projectId", "attachmentId", { name: "file", path: "read" }], argDescriptions: { projectId },
      options: [...mutation, { flag: "--media-type <type>", description: "IANA media type, for example image/png", required: true },
        { flag: "--filename <name>", description: "Stored filename; defaults to the input basename" }, { flag: "--description <text>", description: "Short attachment description" }],
      rpc: "attachmentAdd",
      params: async (a, ctx) => {
        const input = await data(a, ctx, defined({ id: a.attachmentId, filename: a.filename || path.basename(String(a.file)), mediaType: a.mediaType, description: a.description }));
        delete input.body;
        input.contentBase64 = (await readFile(ctx.path(a.file))).toString("base64");
        return { projectId: a.projectId, input, options: guards(a) };
      },
    },
    "attachment list": { description: "A page of a project's attachments", risk: "read", args: ["projectId"], argDescriptions: { projectId }, options: page(),
      rpc: "attachmentList", params: (a) => ({ projectId: a.projectId, options: pageOf(a) }) },
    "attachment show": { description: "One attachment (its content with --include-content)", risk: "read", args: ["projectId", "attachmentId"], argDescriptions: { projectId },
      options: [{ flag: "--include-content", description: "Include canonical base64 content" }],
      rpc: "attachmentRead", params: (a) => ({ projectId: a.projectId, attachmentId: a.attachmentId, options: { includeContent: Boolean(a.includeContent) } }) },
    "attachment remove": { description: "Remove an attachment", risk: "destructive", args: ["projectId", "attachmentId"], argDescriptions: { projectId }, options: mutation,
      rpc: "attachmentRemove", params: (a) => ({ projectId: a.projectId, attachmentId: a.attachmentId, options: guards(a) }) },
    activity: { description: "A page of a project's change history", risk: "read", args: ["projectId"], argDescriptions: { projectId }, options: page("100"),
      rpc: "activity", params: (a) => ({ projectId: a.projectId, options: pageOf(a, 100) }) },
    doctor: { description: "Check a project's records and fix nothing", risk: "read", args: ["projectId"], argDescriptions: { projectId }, rpc: "doctor", params: (a) => ({ projectId: a.projectId }) },
    // The Assistant's own Projects tool: operations by name, on the active workspace, signed by the thread.
    read: {
      description: "Read projects state (operation: context, task_list, document_read, ...; all in its usage)", quick: true,
      surface: "assistant-only", reason: "The Assistant's Projects tool (projects_read): defaults to the active workspace and is rendered in the thread; os-cfg has each operation as its own command (projects task list, ...).",
      examples: [{ args: { operation: "task_list", projectId: "p1" } }],
      // Every operation, named (an enum): usage lists them and a guess is refused with them (projects-operations.js).
      args: z.object({ operation: z.enum(PROJECTS_READ_OPERATIONS), projectId: z.string().optional(), taskId: z.string().optional(), documentId: z.string().optional(), query: z.string().optional(), options: obj.optional() }).passthrough(),
      positional: ["operation"],
      effect: "read",
      to: (a) => ({ tool: "projects_read", args: a }),
    },
    write: { allowance: asksAgain("carries any Projects change, deleting ones too"),
      description: "Change projects state (operation: task_create, comment_add, ...; all in its usage)", quick: true,
      surface: "assistant-only", reason: "The Assistant's Projects tool (projects_write): signs each change as the thread (assistant:<thread>) on the active workspace; os-cfg has each operation as its own command (projects task create, ...).",
      examples: [{ args: { operation: "task_create", projectId: "p1", input: { title: "Write release notes" } } }],
      args: z.object({ operation: z.enum(PROJECTS_WRITE_OPERATIONS), projectId: z.string().optional(), taskId: z.string().optional(), input: obj.optional(), patch: obj.optional(), options: obj.optional() }).passthrough(),
      positional: ["operation"],
      effect: "change",
      to: (a) => ({ tool: "projects_write", args: a }),
    },
  },
});
