// PlanApprovals -- asking once, up front, for what a task will need.
//
// The Assistant lists the actions it foresees (request_permissions). Each is checked like the
// real call would be; what the profile allows needs nothing, what the reviewer allows (Auto)
// is pre-approved, and only the rest reaches the user, on one card (with the password when
// any of them needs administrator rights). The exact same actions (same command line, path,
// host, RPC method and parameters) then run without asking again, for as long as the user's
// request implies -- the Assistant infers it and the card states it:
//   task         -- until the task is done: the Assistant's final reply with none of its
//                   background jobs still running (the default);
//   conversation -- for the rest of this conversation (ongoing or repeated work);
//   until        -- until a time the user named ("for two hours", "today"), at most 30 days.
// A command outside the sandbox or as administrator is never covered: each one is decided when it runs. What the
// person agreed to up front is only told to Auto mode's reviewer (`agreed`; decision for 0.3, 2026-12-17, spec §20.1).
// Nothing broader than the listed actions is ever covered. A sub-agent is covered by what was
// approved in the conversation that started it (and that one's parents), for the same actions
// and as long as they last there: "do this" approved once is not asked again by the helper the
// Assistant hands it to (2026-12-04). Never the other way round.
import { sinceStart } from "../../../../../user-session-server/src/runtime-kit/TimeSinceStart.js";
import { runsOutside, targetsOf } from "./PermissionProfiles.js";
import { bareLine, isPlainLine } from "./ShellLine.js";
import { commandFolder, namesClimbingPath } from "./CommandFolder.js";
import { resourceOf, describeResource } from "./ResourceScopes.js";
import { coversFile } from "./ReplacedFiles.js";
import { realOperations } from "./RealOperation.js";

const MAX_UNTIL_MS = 30 * 24 * 60 * 60 * 1000;

/** The lifetime the Assistant inferred, cleaned: {type: "task"|"conversation"|"until", until?}. */
export function normalizeLifetime(lifetime, now = Date.now()) { // time of day: a person named it
  const type = typeof lifetime === "string" ? lifetime : lifetime?.type;
  if (type === "conversation") return { type: "conversation" };
  if (type === "until") {
    const at = Date.parse(typeof lifetime === "object" ? lifetime.until : "");
    if (Number.isFinite(at) && at > now) return { type: "until", until: Math.min(at, now + MAX_UNTIL_MS) };
  }
  return { type: "task" };
}

/** How the card and results say it. */
export function describeLifetime(lifetime) {
  if (lifetime.type === "conversation") return "for the rest of this conversation";
  if (lifetime.type === "until") return `until ${new Date(lifetime.until).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`;
  return "until this task is done";
}
export const PLAN_MAX_ITEMS = 12;

/** Tools a plan may list: the ones whose calls can need an answer. */
export const PLANNABLE_TOOLS = new Set([
  "run_shell_command", "run_privileged", "read_file", "list_directory", "search_files", "write_file", "edit_file", "delete_file", "grant_file_scope",
  "request_sandbox_access", "os_rpc_call", "os_semantic_ui", "web_fetch", "secret_type", "secret_generate",
]);

// Spaces between the words of a plain line are incidental; any other line is the same one byte for byte.
const sameLine = (line) => (isPlainLine(line) && !/['"]/u.test(line) ? line.replace(/ +/gu, " ") : line);

/** Why an approval given up front could not cover this call, with what to do instead, or null. */
export function notPlannable(toolName, args = {}) {
  if (namesClimbingPath(toolName, args)) return { reason: "Names a path with \"..\", which can lead to another file than it reads.", fix: "Write the whole path without \"..\"." };
  if (realOperations(toolName, args).some(({ id }) => id === "rpc:WorkflowRpc.approve")) return { reason: "A workflow is approved on a card of its own, which says what it reads.", fix: "Call it when you need it." };
  if (!["run_shell_command", "run_privileged"].includes(toolName)) return null;
  const { needed, folder } = commandFolder(toolName, args);
  return needed && !folder ? { reason: "What it does depends on the folder it runs in, which is not given.", fix: "Pass cwd (the whole path of the folder) here and in the call." } : null;
}

/** What makes two calls "the same action": the target, and the folder where the command depends on it; never
 * incidental arguments (timeouts, reasons). Null for a call no approval given up front covers (notPlannable). */
export function actionKey(toolName, args = {}) {
  if (notPlannable(toolName, args)) return null;
  const target = targetsOf(toolName, args);
  let what;
  if (target?.kind === "command") {
    const secrets = args.secret_env && typeof args.secret_env === "object" ? Object.keys(args.secret_env).sort().map((k) => `${k}=${String(args.secret_env[k]).trim().toLowerCase()}`) : [];
    const { folder } = commandFolder(toolName, args);
    what = `${sameLine(bareLine(target.line))}${folder ? ` [in ${folder}]` : ""}${args.unsandboxed === true ? " [unsandboxed]" : ""}${secrets.length ? ` [secrets ${secrets.join(",")}]` : ""}`;
  }
  else if (target?.paths) what = target.paths.join("\u0000");
  else if (target?.kind === "rpc") what = `${target.value} ${stableJson(args.params ?? {})}`;
  else if (target?.value) what = target.value;
  else what = stableJson(args);
  return `${toolName}\u0000${what}`;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

/** Cleans the model's list: known tools, plain objects, at most PLAN_MAX_ITEMS, no duplicates. */
/** `settle(tool, args)`: the planned call as it will run (SettledCall.js); one that cannot be settled comes back
 * with `invalid`, the reason, and is never approved. */
export function normalizePlanItems(items, settle = null) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const tool = String(item?.tool || "");
    if (!PLANNABLE_TOOLS.has(tool)) continue;
    let args = item?.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args : {};
    let invalid = null;
    try { if (settle) args = settle(tool, item?.args); } catch (error) { invalid = error.message; }
    const key = actionKey(tool, args) || `${tool} ${stableJson(args)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tool, args, why: String(item?.why || "").slice(0, 300), ...(invalid ? { invalid } : {}) });
    if (out.length >= PLAN_MAX_ITEMS) break;
  }
  return out;
}

export class PlanApprovals {
  constructor({ now = () => Date.now(), since = sinceStart } = {}) { // time of day: with `since`
    this.now = now;
    this.since = since;
    this.byThread = new Map(); // threadId -> Map(key -> { lifetime, byUser })
    this.held = new Map(); // `${threadId}:${toolCallId}` -> items the reviewer allowed while the card waits
    this.parents = new Map(); // sub-agent threadId -> the threadId that started it
    this.resources = new Map(); // threadId -> Map(`${kind}\u0000${id}` -> { lifetime, byUser }) (ResourceScopes)
    this.folders = new Map(); // threadId -> [{ folder, deep }]: one yes for changing the files in it, for this task (ReplacedFiles)
    this.written = new Map(); // threadId -> Map(file -> state): what the Assistant wrote in this task
    this.created = new Map(); // threadId -> Set(`${kind}\u0000${id}`): resources this conversation created
  }

  /** A lifetime until a named time, with its end measured from the computer's start: a clock set back never makes it longer. */
  _measured(lifetime) {
    return lifetime.type === "until" && lifetime.endsAt === undefined ? { ...lifetime, endsAt: this.since() + lifetime.until - this.now() } : lifetime;
  }

  /** An entry that is over neither outlasts a new approval nor lends it anything. */
  _live(entry) { return entry && !this._over(entry) ? entry : undefined; }

  _over({ lifetime }) { return lifetime.type === "until" && (lifetime.until <= this.now() || lifetime.endsAt <= this.since()); }

  /** Approve the changes to resources this task creates ([{kind, id}], ResourceScopes). */
  grantResources(threadId, resources, { byUser, lifetime = { type: "task" } }) {
    const map = this.resources.get(threadId) || new Map();
    for (const { kind, id } of resources) {
      const key = `${kind}\u0000${id}`;
      const prior = this._live(map.get(key));
      map.set(key, { lifetime: longer(prior?.lifetime, this._measured(lifetime)), byUser: byUser || prior?.byUser === true });
    }
    this.resources.set(threadId, map);
    return lifetime;
  }

  /** A call finished: when it created a resource, this conversation now owns it. */
  noteResult(threadId, toolName, args, result) {
    const r = resourceOf(toolName, args);
    if (!r?.creates || !succeeded(result)) return;
    const set = this.created.get(threadId) || new Set();
    set.add(`${r.kind}\u0000${r.id}`);
    this.created.set(threadId, set);
  }

  /** The resource grant covering this call, or null (never a gate). */
  _coversResource(threadId, toolName, args) {
    const r = resourceOf(toolName, args);
    if (!r) return null;
    const key = `${r.kind}\u0000${r.id}`;
    let grant = null, owned = false;
    const seen = new Set();
    for (let id = threadId; id && !seen.has(id) && seen.size < 8; id = this.parents.get(id)) {
      seen.add(id);
      const entry = this.resources.get(id)?.get(key);
      if (entry && !this._over(entry)) grant = grant || entry;
      if (this.created.get(id)?.has(key)) owned = true;
    }
    // Creating it is covered; changing it only once this conversation created it.
    return grant && (r.creates || owned) ? { ...grant, resource: { kind: r.kind, id: r.id } } : null;
  }

  /** This thread and the ones that started it. */
  *_line(threadId) {
    const seen = new Set();
    for (let id = threadId; id && !seen.has(id) && seen.size < 8; id = this.parents.get(id)) { seen.add(id); yield id; }
  }

  /** A yes to changing one file covers its folder until the task is done (ReplacedFiles.folderOfYes). */
  grantFolder(threadId, yes) { this.folders.set(threadId, [...(this.folders.get(threadId) || []), yes]); }
  coversFolder(threadId, file, own) {
    for (const id of this._line(threadId)) if (this.folders.get(id)?.some((yes) => coversFile(yes, file, own))) return true;
    return false;
  }

  /** What the Assistant wrote in this task, and as it left it: changing that again loses nothing of the person's. */
  noteWritten(threadId, file, state) {
    const files = this.written.get(threadId) || new Map();
    files.set(file, state);
    this.written.set(threadId, files);
  }
  wrote(threadId, file, state) {
    for (const id of this._line(threadId)) if (this.written.get(id)?.get(file) === state) return true;
    return false;
  }

  /** A sub-agent's thread inherits its parent's approvals. */
  link(childThreadId, parentThreadId) {
    if (childThreadId && parentThreadId && childThreadId !== parentThreadId) this.parents.set(childThreadId, parentThreadId);
  }

  grant(threadId, items, { byUser, lifetime = { type: "task" } }) {
    const map = this.byThread.get(threadId) || new Map();
    for (const { tool, args } of items) {
      const key = actionKey(tool, args);
      if (!key) continue;
      const prior = this._live(map.get(key));
      const secret = tool.startsWith("secret_") || Object.keys(args?.secret_env || {}).length > 0; // never longer than the task, whatever the plan asked for
      map.set(key, { lifetime: secret ? { type: "task" } : longer(prior?.lifetime, this._measured(lifetime)), byUser: byUser || prior?.byUser === true, ...(secret ? { secret } : {}), ...(runsOutside(tool, args) ? { outside: true } : {}) });
    }
    this.byThread.set(threadId, map);
    return lifetime;
  }

  /** The task is done: its task-long approvals end. */
  endTask(threadId, { secretsOnly = false } = {}) {
    if (!secretsOnly) { this.folders.delete(threadId); this.written.delete(threadId); }
    const scoped = secretsOnly ? null : this.resources.get(threadId);
    if (scoped) { for (const [key, entry] of scoped) if (entry.lifetime.type === "task") scoped.delete(key); if (!scoped.size) this.resources.delete(threadId); }
    const map = this.byThread.get(threadId);
    if (!map) return;
    for (const [key, entry] of map) if (entry.lifetime.type === "task" && (!secretsOnly || entry.secret)) map.delete(key);
    if (!map.size) this.byThread.delete(threadId);
  }

  /** The pre-approval covering this exact action, or null. A gate (credentials, the
   * Assistant's own access) is covered only by the user's own approval. */
  covers(threadId, toolName, args, { gate = false } = {}) {
    if (runsOutside(toolName, args)) return null;
    if (!gate) { const scoped = this._coversResource(threadId, toolName, args); if (scoped) return scoped; }
    return this._listed(threadId, toolName, args, gate);
  }

  /** Whether the person agreed to this exact step up front: told to the reviewer, never a permission. */
  agreed(threadId, toolName, args) { return Boolean(this._listed(threadId, toolName, args, true)); }

  _listed(threadId, toolName, args, byUserOnly) {
    const seen = new Set();
    for (let id = threadId; id && !seen.has(id) && seen.size < 8; id = this.parents.get(id)) {
      seen.add(id);
      const entry = this._listedHere(id, toolName, args, byUserOnly);
      if (entry) return entry;
    }
    return null;
  }

  _listedHere(threadId, toolName, args, byUserOnly) {
    const map = this.byThread.get(threadId);
    if (!map) return null;
    for (const [key, entry] of map) if (this._over(entry)) map.delete(key);
    const key = actionKey(toolName, args);
    const entry = key && map.get(key);
    return !entry || (byUserOnly && !entry.byUser) ? null : entry;
  }

  list(threadId) {
    const live = ([, e]) => !this._over(e);
    return [...[...(this.byThread.get(threadId) || new Map()).entries()].filter(live)
      .map(([key, e]) => ({ action: key.replace("\u0000", ": ").replace(/\u0000/gu, ", "), lasts: describeLifetime(e.lifetime), byUser: e.byUser, ...(e.outside ? { checkedWhenItRuns: true } : {}) })),
    ...(this.folders.get(threadId) || []).map(({ folder, deep }) => ({ action: `change files in ${folder}${deep ? " and its subfolders" : ""}`, lasts: describeLifetime({ type: "task" }), byUser: true })),
    ...[...(this.resources.get(threadId) || new Map()).entries()].filter(live)
      .map(([key, e]) => { const [kind, id] = key.split("\u0000"); return { action: describeResource({ kind, id }), lasts: describeLifetime(e.lifetime), byUser: e.byUser }; })];
  }

  hold(threadId, toolCallId, items) { this.held.set(`${threadId}:${toolCallId}`, items); }

  release(threadId, toolCallId) {
    const key = `${threadId}:${toolCallId}`;
    const items = this.held.get(key) || [];
    this.held.delete(key);
    return items;
  }

  forget(threadId) {
    this.byThread.delete(threadId);
    this.resources.delete(threadId);
    this.created.delete(threadId);
    this.folders.delete(threadId);
    this.written.delete(threadId);
    this.parents.delete(threadId);
    for (const key of this.held.keys()) if (key.startsWith(`${threadId}:`)) this.held.delete(key);
  }
}

/** An RPC call that went through: neither the call nor the method's own envelope says ok: false. */
function succeeded(result) {
  if (!result || typeof result !== "object" || result.error || result.ok === false || result.refused || result.interrupted) return false;
  return result.result?.ok !== false;
}

const RANK = { task: 0, until: 1, conversation: 2 };
function longer(a, b) {
  if (!a) return b;
  if (a.type === "until" && b.type === "until") return a.until >= b.until ? a : b;
  return RANK[a.type] >= RANK[b.type] ? a : b;
}
