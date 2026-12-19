// The Projects tool's operations, named once: the projects_read / projects_write schemas, the `projects read` /
// `projects write` command descriptions and the unknown-operation answer all use these lists.
// 2026-12-10 test VM: a turn guessed 'list' and then 'operations', got only "Unknown Projects read operation", and
// gave up on Projects. The answer now names the closest valid operations and all of them, so one retry lands.

export const PROJECTS_READ_OPERATIONS = ["capabilities", "context", "workspaces", "task_list", "task_read", "task_search",
  "comment_list", "comment_read", "document_list", "document_read", "document_search", "milestone_list", "milestone_read",
  "procedure_list", "procedure_read", "workflow_list", "workflow_read", "folder_list", "attachment_list", "attachment_read",
  "activity", "doctor"];

export const PROJECTS_WRITE_OPERATIONS = ["workspace_create", "workspace_activate", "task_create", "task_update", "task_move",
  "task_claim", "task_release", "task_archive", "comment_add", "document_create", "document_update", "milestone_create",
  "milestone_update", "procedure_create", "procedure_update", "folder_associate", "folder_remove", "workflow_create",
  "workflow_update", "attachment_add", "attachment_remove"];

// Words a guess may use for a word an operation uses.
const SAME = { operations: "capabilities", ops: "capabilities", commands: "capabilities", help: "capabilities", what: "capabilities",
  projects: "workspaces", project: "workspaces", workspace: "workspaces", get: "read", show: "read", open: "read", view: "read",
  find: "search", query: "search", all: "list", new: "create", add: "create", make: "create", edit: "update", change: "update",
  set: "update", tasks: "task", documents: "document", docs: "document", doc: "document", notes: "document", note: "document",
  milestones: "milestone", comments: "comment", workflows: "workflow", folders: "folder", attachments: "attachment",
  history: "activity", log: "activity", status: "doctor", health: "doctor", info: "context", current: "context", delete: "archive", remove: "archive" };

const wordsOf = (name) => String(name || "").toLowerCase().split(/[^a-z]+/u).filter(Boolean).map((w) => SAME[w] || w);

/** The valid operations closest to a guess (sharing its words), best first; at most `limit`. */
export function closestOperations(guess, valid, limit = 4) {
  const want = new Set(wordsOf(guess));
  if (!want.size) return [];
  return valid.map((op, index) => ({ op, index, shared: wordsOf(op).filter((w) => want.has(w)).length }))
    .filter((x) => x.shared > 0)
    .sort((a, b) => b.shared - a.shared || a.index - b.index)
    .slice(0, limit).map((x) => x.op);
}

/** The answer to an unknown operation: the closest valid ones, then all of them. */
export function unknownOperation(kind, operation, valid) {
  const closest = closestOperations(operation, valid);
  return { ok: false, code: "UNKNOWN_OPERATION",
    error: `Unknown Projects ${kind} operation '${operation}'${closest.length ? `; closest: ${closest.join(", ")}` : ""}. Operations: ${valid.join(", ")}.` };
}
