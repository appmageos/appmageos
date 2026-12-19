// One call, one object (security reviews 2026-12-17: an empty `script` beside an `argv`, or a script given as a
// list, was shown to the check as one thing and run as another). Every tool call is settled here once, before
// anything looks at it: the exclusions, the rules, the reviewer, the card, the plan, the log and the tool itself
// then all read this same object, which cannot change any more. What has no single meaning is refused: a wrong
// type, a field the tool does not have, two forms of the same thing at once.
import { normalizePrivilegedRequest } from "../privileged/PrivilegedCommand.js";
import { isBuiltFromSpec, markBuiltFromSpec } from "../commands/cli/declaredPaths.js";

const settled = new WeakMap(); // the object -> the tool it was settled for
/** Whether the object was settled, and (when given) for this tool. */
export const isSettled = (args, toolName = null) => Boolean(args) && typeof args === "object" && settled.has(args) && (toolName === null || settled.get(args) === toolName);

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}
/** An object the server itself made for a call (a preview made from live state): settled as it is. */
export function settledByServer(toolName, args) { freeze(args); settled.set(args, toolName); return args; }

const bad = (message) => { throw Object.assign(new Error(message), { code: "INVALID_CALL" }); };
const kind = (value) => (value === null ? "null" : Array.isArray(value) ? "a list" : typeof value === "object" ? "an object" : `a ${typeof value}`);

// As a field of plain data they decide how the object reads as text, or what it inherits.
const NOT_DATA = new Set(["toString", "valueOf", "__proto__"]);

/** A copy that is data only: no getters, no methods, nothing shared with the caller. */
function copy(value, at, depth = 0) {
  if (depth > 0 && isSettled(value)) return value; // a planned call, settled on its own
  if (depth > 64) bad(`${at} is nested too deep.`);
  if (value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value)) return value;
  if (typeof value !== "object" || (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) bad(`${at} is not plain data.`);
  if (Array.isArray(value)) return Array.from(value, (item, i) => copy(item === undefined ? null : item, `${at}[${i}]`, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (NOT_DATA.has(key)) bad(`${at} cannot have a field called ${key}.`);
    if (item !== undefined) out[key] = copy(item, `${at}.${key}`, depth + 1);
  }
  return out;
}

/** The value as its schema's type. A number or yes/no written as text (and the reverse) has one meaning; nothing else is converted. */
function typed(schema, value, at) {
  const type = schema?.type;
  if (type === "string") {
    if (typeof value === "string") return value;
    return ["number", "boolean"].includes(typeof value) ? String(value) : bad(`${at} must be text, not ${kind(value)}.`);
  }
  if (type === "number" || type === "integer") {
    const number = typeof value === "string" && /^-?\d+(?:\.\d+)?$/u.test(value.trim()) ? Number(value) : value;
    return typeof number === "number" ? number : bad(`${at} must be a number, not ${kind(value)}.`);
  }
  if (type === "boolean") {
    if (value === "true" || value === "false") return value === "true";
    return typeof value === "boolean" ? value : bad(`${at} must be true or false, not ${kind(value)}.`);
  }
  if (type === "array") return Array.isArray(value) ? value.map((item, i) => typed(schema.items, item, `${at}[${i}]`)) : bad(`${at} must be a list, not ${kind(value)}.`);
  if (type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) bad(`${at} must be an object, not ${kind(value)}.`);
    if (isSettled(value)) return value;
    for (const [name, item] of Object.entries(value)) {
      const inner = Object.hasOwn(schema.properties || {}, name) ? schema.properties[name] : schema.additionalProperties;
      if (inner && typeof inner === "object" && item !== null) value[name] = typed(inner, item, `${at}.${name}`);
    }
  }
  return value;
}

// Fields a command's own translation adds (commands/): not in the tool's description, so a model cannot give them.
const fromSpec = (args) => isBuiltFromSpec(args?.params);

const SURFACE = /^[a-z][a-z0-9_-]*(?::[\w.:-]+)?$/u; // desktop, system_overlay, app:org.example.App
/** What only this tool can say about two forms of one thing. */
const FORMS = {
  run_privileged(args) {
    const request = normalizePrivilegedRequest(args); // the request that runs; it throws for what cannot, and for both at once
    return { ...args, ...(request.script === undefined ? { argv: request.argv } : { script: request.script }), cwd: request.cwd, timeoutSeconds: request.timeout };
  },
  // The rules go by appId, the click goes to the surface: without an appId they could be two different apps.
  os_semantic_ui(args) {
    const surface = args.target?.surface;
    if (surface !== undefined && (typeof surface !== "string" || !SURFACE.test(surface))) bad("target.surface must be the name of a live surface, as os find / live_list gives it.");
    if (surface?.startsWith("app:") && !args.target.appId) bad("target needs the appId of the app the surface belongs to (os find / live_list gives it).");
    return args;
  },
};

/**
 * @param {string} toolName
 * @param {object} args       as the model, a plan or a command's translation gave them
 * @param {object|null} schema  the tool's `parameters` schema; null for a tool that describes none
 * @returns {object} the one object to check, show and run. Throws INVALID_CALL.
 */
export function settleCall(toolName, args, schema) {
  if (isSettled(args, toolName)) return args;
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) bad(`The inputs of ${toolName} must be an object, not ${kind(args)}.`);
  const built = fromSpec(args);
  const given = copy(args ?? {}, toolName);
  let out = {};
  for (const [name, value] of Object.entries(given)) {
    if (value === null) continue; // not given
    if (name === "approval" && !Object.hasOwn(schema?.properties || {}, name)) continue; // the loop's own mark, never an input
    if (name === "paths" && toolName === "os_rpc_call") { if (built) out.paths = value; else bad("os_rpc_call has no input paths."); continue; }
    if (schema && !Object.hasOwn(schema.properties || {}, name)) bad(`${toolName} has no input ${name} (it has: ${Object.keys(schema.properties || {}).join(", ") || "none"}).`);
    out[name] = typed(schema?.properties?.[name], value, name);
  }
  if (Object.hasOwn(FORMS, toolName)) out = FORMS[toolName](out);
  if (built && out.params) markBuiltFromSpec(out.params);
  return settledByServer(toolName, out);
}
