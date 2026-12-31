// The workflow file format -- one JSON object whose action steps are the Assistant's
// own OS commands and whose control steps are a fixed, data-only set (no code). Shared by the
// validator, the engine and the store, so all three agree on what a workflow is.
import { createHash } from "node:crypto";
import { canonicalJson } from "../../automation/AutomationCatalogService.js";

/** Each step names exactly one of these as a key (`{ "do": "files move", ... }`). */
export const STEP_KINDS = Object.freeze(["do", "if", "switch", "each", "repeat", "wait", "set", "ask", "agent", "notify", "stop", "script"]);

/** The other keys each kind may carry (besides its own key, `id` and `note`). */
export const STEP_KEYS = Object.freeze({
  do: ["args", "onError"],
  if: ["then", "else"],
  switch: ["cases", "default"],
  each: ["max", "steps"],
  repeat: ["steps"],
  wait: [],
  set: [],
  ask: ["options", "timeoutMs"],
  agent: ["input", "answers"],
  notify: ["title"],
  stop: ["status"],
  script: ["cwd", "onError"],
});

/** Kinds whose outcome later steps read as `{{steps.<id>.*}}`. */
export const RESULT_KINDS = Object.freeze(new Set(["do", "script", "agent", "ask", "each"]));

/** What `{{steps.<id>.<field>}}` may read. */
export const STEP_FIELDS = Object.freeze(new Set(["ok", "result", "error", "code", "answer", "text"]));

/** Where a template may read from. */
export const ROOTS = Object.freeze(new Set(["event", "context", "vars", "steps", "item", "run"]));
export const RUN_FIELDS = Object.freeze(new Set(["id", "workflowId", "startedAt", "trigger"]));

/** Defaults and hard caps; a workflow may lower or raise a default up to its cap. */
export const LIMITS = Object.freeze({
  maxSteps: { default: 500, cap: 5000 },
  maxRunMs: { default: 30 * 60_000, cap: 24 * 3_600_000 },
  maxLoop: { default: 100, cap: 1000 },
  maxWaitMs: { default: 3_600_000, cap: 24 * 3_600_000 },
});

export const MAX_DEPTH = 8;
export const MAX_STATIC_STEPS = 500;
export const ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;
export const TOP_KEYS = Object.freeze(new Set(["id", "name", "description", "version", "limits", "sample", "schedule", "steps"]));
/** Kept by the store, never written by the author (stripped on create). */
export const MANAGED_KEYS = Object.freeze(["approval", "createdAt", "updatedAt", "createdBy", "digest", "requiresApproval", "private", "lastScheduledRun"]);

export const sha256 = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The limits a workflow runs under: its own values, else the defaults (caps are checked by the validator). */
export function limitsOf(workflow = {}) {
  const own = workflow.limits && typeof workflow.limits === "object" ? workflow.limits : {};
  return Object.fromEntries(Object.entries(LIMITS).map(([key, { default: value }]) => [key, Number.isFinite(own[key]) ? own[key] : value]));
}

/**
 * What an approval covers: the steps, limits and schedule (when it runs unattended). Any change to
 * them needs a new approval. A workflow without a schedule keeps the digest it had before schedules.
 */
export function digestOf(workflow = {}) {
  return sha256(canonicalJson({ steps: workflow.steps ?? null, limits: workflow.limits ?? null, ...(workflow.schedule !== undefined ? { schedule: workflow.schedule } : {}) }));
}

/** The one kind key a step carries, or null (none or several: the validator says which). */
export function kindOf(step) {
  if (!step || typeof step !== "object" || Array.isArray(step)) return null;
  const kinds = STEP_KINDS.filter((kind) => Object.hasOwn(step, kind));
  return kinds.length === 1 ? kinds[0] : null;
}

/** A step's place, for errors and logs: "steps[2].then[0]". */
export const atOf = (path) => path.reduce((text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${part}` : part), "");

/** The step list at a path ([ "steps" ], [ "steps", 2, "then" ], ...). */
export function listAt(workflow, path) {
  let value = workflow;
  for (const part of path) value = value?.[part];
  return Array.isArray(value) ? value : null;
}

/** The workflow without its managed fields (what an author writes). */
export function authored(workflow = {}) {
  const copy = { ...workflow };
  for (const key of MANAGED_KEYS) delete copy[key];
  return copy;
}

/** A readable workflow id from its name ("File invoices" -> "file-invoices"). */
export function slugOf(name) {
  const slug = String(name || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48);
  return /^[a-z]/u.test(slug) ? slug : `wf-${slug || "workflow"}`.slice(0, 48);
}
