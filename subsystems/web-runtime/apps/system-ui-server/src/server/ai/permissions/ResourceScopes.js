// ResourceScopes -- one up-front approval for the changes a task makes to a thing it creates
// (a launch video asked 16 times, once per import, narration and edit).
//
// A command pack declares the resources its commands work on: a kind ("studio.document"), the
// RPC methods that change one, and which parameter names it (`project`; `id` for the method that
// creates it). The Assistant asks once, with `agent permissions request` and
// `resources: [{kind, id}]`; the card says "Changes to the video 'X' this task creates".
// After that, a call is covered when
//   - its method is a registered local-write method of that kind (decided from the real RPC
//     call, never from anything the model says about it), and
//   - its parameter names the granted id, and
//   - it creates that resource, or the resource was created in this conversation (a
//     document that already existed is not "the one this task creates": changes to it ask).
// Nothing else is ever covered: deletes, shell, other apps and other documents ask as before.
// Grants are kept with the other up-front approvals (PlanApprovals) and end with the task.

const KINDS = new Map(); // kind -> { kind, noun, methods: Map(method -> { param, creates }) }

/**
 * Declare a resource kind. `methods` maps "Rpc.method" -> { param, creates? }: the parameter
 * that names the resource, and whether the call creates it. Only list methods that change the
 * resource and nothing else (no deletes).
 */
export function registerResourceKind({ kind, noun, methods }) {
  if (!kind || !noun || !methods) throw new Error("registerResourceKind needs kind, noun and methods.");
  const entry = KINDS.get(kind) || { kind, noun, methods: new Map() };
  for (const [method, spec] of Object.entries(methods)) {
    if (!spec?.param) throw new Error(`registerResourceKind ${kind}: ${method} needs the parameter that names it.`);
    entry.methods.set(method, { param: spec.param, creates: spec.creates === true });
  }
  KINDS.set(kind, entry);
  return entry;
}

export function resourceKind(kind) { return KINDS.get(String(kind ?? "")) || null; }

/** The resource a tool call changes, or null: { kind, id, creates }. */
export function resourceOf(toolName, args = {}) {
  if (toolName !== "os_rpc_call" && toolName !== "os_cfg_call_rpc") return null;
  const method = String(args?.method ?? "");
  for (const entry of KINDS.values()) {
    const spec = entry.methods.get(method);
    if (!spec) continue;
    const id = args?.params?.[spec.param];
    if (typeof id !== "string" || !id) return null;
    return { kind: entry.kind, id, creates: spec.creates };
  }
  return null;
}

/** The method that creates a kind (to check a grant as the real first call would be). */
export function creatingMethod(kind) {
  const entry = KINDS.get(kind);
  if (!entry) return null;
  for (const [method, spec] of entry.methods) if (spec.creates) return { method, param: spec.param };
  return null;
}

/** Cleans the model's resources: registered kinds, a plain id, no duplicates, at most `max`. */
export function normalizeResources(resources, max = 4) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(resources) ? resources : []) {
    const kind = String(r?.kind ?? "");
    const id = String(r?.id ?? "").trim();
    if (!KINDS.has(kind) || !id || id.length > 200) continue;
    const key = `${kind}\u0000${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, id });
    if (out.length >= max) break;
  }
  return out;
}

/** The card's line for one resource: "Changes to the video 'subs-launch' this task creates". */
export function describeResource({ kind, id }) {
  return `Changes to the ${resourceKind(kind)?.noun ?? kind} '${id}' this task creates`;
}
