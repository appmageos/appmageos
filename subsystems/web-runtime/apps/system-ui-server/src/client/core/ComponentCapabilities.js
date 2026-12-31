import { contractError } from "./ApplicationContract.js";

// Metadata never becomes a public method/DOM registry. Only SDK-created
// functions are eligible; arbitrary getters and component fields are ignored.
const definitions = new WeakMap();
const bindings = new WeakMap();
const EMPTY_INPUT = Object.freeze({ type: "object", additionalProperties: false });
// For the agent capability catalogue only (never executed): intents -- how people ask
// for it; evidence -- "event" or "result" when a change has no verifier because its result is
// the proof; agent: false -- not offered to agents (a toggle whose exact "set" form exists).
// everyday: true -- an on-screen control undone the same way (pause, next track), run without asking.
// risk -- what the Assistant needs before running it: "read" (no change), "local-write" (a local,
// reversible change), "outward" (leaves the machine: send, call, publish), "destructive" or
// "privileged". Required on every command (app-spec §11.3; the catalogue generator
// refuses a command without it). It raises the class the command's name suggests ("click" reads
// as a local change, but a click can send or buy: risk: "outward"); it never lowers it.
// humanOnly: true -- the person's own approval (Allow, Join, Always): the Assistant and stored
// automations are refused where the press is dispatched (UiController; os-ui-controller §Human-only).
// asksPerson: true -- called by the Assistant or an automation, a card asks a person each time (core/asks-person.js).
// Every command that ends in an RPC method with that declaration says so too; the build compares them.
// background: true -- its effect needs no window on screen (Media's playback.open: music plays in
// the panel's media control). When the app has to be started for it, its window is created hidden;
// the app opens only when the person asks for it (for example "play some focus music").
const COMMAND_FIELDS = new Set(["id", "description", "inputSchema", "enabled", "verify", "timeoutMs", "intents", "evidence", "agent", "everyday", "risk", "humanOnly", "asksPerson", "runsCode", "background", "paths", "destinations", "returns", "private", "overlaps", "sameAction", "loses", "localWhen"]);
// paths, destinations -- which inputs name a file or an address, and how it is used: { filePath: "read",
// "attachments[].path": "read", url: "fetch" }. The permission gates read them (app-spec §11.3.1).
// A path mode can add what follows from another input ("read-tree, write-tree if move"; server/permissions/DeclaredPaths.js
// lists them all, and the catalogue generator refuses one it doesn't know).
const DECLARED_INPUTS = { paths: ["read", "read-tree", "write", "write-tree", "write-into", "none"], destinations: ["fetch", "none"] };
const declaredModeOf = (field, mode) => (field === "paths" && typeof mode === "string" ? mode.split(", ")[0] : mode);
// sameAction: { "ChatRpc.saveDraft": "why" } -- the command and that RPC method are asked about differently, and why that
// is right. The build compares them (scripts/lib/same-action.mjs); without a reason they carry the same class.
// loses: { discardChanges: true } -- with these inputs it throws away what the person had, so it is asked about as
// "destructive" (server/permissions/Loses.js).
// localWhen: { lan: "not on" } -- an "outward" command that stays on this computer with these inputs, and then asks no
// question (server/permissions/LocalWhen.js).
// overlaps: true -- may run while another of the app's commands is still running, and does not hold others
// back: for a command whose component settles overlap itself (the newest camera choice wins, a setting is
// one assignment). Without it a command waits its turn (COMMAND_BUSY), so one that never finishes, such as
// opening a camera that sends nothing, would block every other control of the app.
// returns: "own" -- a finished run answers only with our own fixed words, numbers and ids, the names of
// apps and settings, and what it was given: never a title, a name or a text somebody else wrote. Without it
// the answer counts as something that was read (app-spec §11.3.1).
const DECLARED_RISKS = new Set(["read", "local-write", "outward", "destructive", "privileged"]);
// private and returns: only a state that says both can be read by the Assistant (ApplicationContract.read, app-spec 11.3.3).
const STATE_FIELDS = new Set(["id", "description", "inputSchema", "subscribe", "intents", "private", "returns"]);
/** What keeps a state's declaration from counting, or null. `private`: a private kind, or { none: why it holds nothing private }. */
function stateDeclarationProblem({ private: kind, returns }) {
  const none = kind && typeof kind === "object" && !Array.isArray(kind) && Object.keys(kind).join() === "none" ? kind.none : null;
  if (!(typeof kind === "string" && /^[a-z]+$/u.test(kind) && kind !== "none") && !(typeof none === "string" && none.trim().length >= 20)) return "private is the private kind it holds, or { none: \"why it holds nothing private\" }";
  return ["own", "others"].includes(returns) ? null : "returns is \"own\" (our own words, numbers, what the person named) or \"others\" (titles, names and addresses somebody else wrote)";
}

function schemaSnapshot(value, depth = 0) {
  if (depth > 16) throw contractError("INVALID_SCHEMA", "Schema nesting exceeds limit");
  if (value === null || typeof value === "string" || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value))) return value;
  if (!value || typeof value !== "object") throw contractError("INVALID_SCHEMA", "Schema must be JSON data");
  const copy = Array.isArray(value) ? [] : Object.create(null);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (Array.isArray(value) && key === "length") continue;
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw contractError("INVALID_SCHEMA", "Schema accessors are not allowed");
    Object.defineProperty(copy, key, { value: schemaSnapshot(descriptor.value, depth + 1), enumerable: true });
  }
  return Object.freeze(copy);
}

function define(kind, metadata, callback) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || typeof callback !== "function") {
    throw contractError("INVALID_DEFINITION", "Capability requires metadata and a callback");
  }
  const allowed = kind === "command" ? COMMAND_FIELDS : STATE_FIELDS;
  const copy = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(metadata))) {
    if (!allowed.has(key) || !Object.hasOwn(descriptor, "value")) {
      throw contractError("INVALID_DEFINITION", `Unsupported capability metadata: ${key}`);
    }
    copy[key] = descriptor.value;
  }
  if (typeof copy.id !== "string" || !/^[a-z][a-z0-9.-]{1,127}$/.test(copy.id)
    || typeof copy.description !== "string" || !copy.description.trim()) {
    throw contractError("INVALID_DEFINITION", "Stable capability ID and description required");
  }
  for (const key of ["enabled", "verify", "subscribe"]) {
    if (copy[key] !== undefined && typeof copy[key] !== "function") {
      throw contractError("INVALID_DEFINITION", `Capability ${key} must be a function`);
    }
  }
  if (copy.intents !== undefined && (!Array.isArray(copy.intents) || copy.intents.length > 16
    || copy.intents.some(intent => typeof intent !== "string" || !intent.trim() || intent.length > 120))) {
    throw contractError("INVALID_DEFINITION", "Capability intents must be up to 16 short phrases");
  }
  if (copy.intents) copy.intents = Object.freeze([...copy.intents]);
  if (copy.evidence !== undefined && copy.evidence !== "event" && copy.evidence !== "result") {
    throw contractError("INVALID_DEFINITION", "Capability evidence must be \"event\" or \"result\"");
  }
  if (copy.overlaps !== undefined && copy.overlaps !== true) throw contractError("INVALID_DEFINITION", "Capability overlaps may only be true");
  if (copy.everyday !== undefined && copy.everyday !== true) throw contractError("INVALID_DEFINITION", "Capability everyday may only be true");
  if (copy.humanOnly !== undefined && copy.humanOnly !== true) throw contractError("INVALID_DEFINITION", "Capability humanOnly may only be true");
  if (copy.asksPerson !== undefined && copy.asksPerson !== true) throw contractError("INVALID_DEFINITION", "Capability asksPerson may only be true");
  if (copy.asksPerson && (copy.everyday || copy.humanOnly)) throw contractError("INVALID_DEFINITION", "A command that asks a person each time is neither everyday nor human-only");
  if (copy.humanOnly && copy.everyday) throw contractError("INVALID_DEFINITION", "A human-only command is the person's approval; it cannot also be everyday");
  // runsCode: true -- the command runs arbitrary code (a terminal's input). It always asks the
  // person, even in Auto mode, so it is outward or worse and never everyday.
  if (copy.runsCode !== undefined && copy.runsCode !== true) throw contractError("INVALID_DEFINITION", "Capability runsCode may only be true");
  if (copy.runsCode && (copy.everyday || !["outward", "destructive", "privileged"].includes(copy.risk))) throw contractError("INVALID_DEFINITION", "A command that runs code is outward or worse, never everyday");
  if (copy.background !== undefined && copy.background !== true) throw contractError("INVALID_DEFINITION", "Capability background may only be true");
  for (const [field, modes] of Object.entries(DECLARED_INPUTS)) if (copy[field] !== undefined) {
    if (!copy[field] || typeof copy[field] !== "object" || Array.isArray(copy[field]) || Object.values(copy[field]).some((mode) => !modes.includes(declaredModeOf(field, mode)))) throw contractError("INVALID_DEFINITION", `Capability ${field} must name inputs with ${modes.join(", ")}`);
    copy[field] = Object.freeze({ ...copy[field] });
  }
  if (copy.loses !== undefined) {
    if (!copy.loses || typeof copy.loses !== "object" || Array.isArray(copy.loses) || !Object.keys(copy.loses).length || Object.values(copy.loses).some((value) => !["string", "boolean"].includes(typeof value))) throw contractError("INVALID_DEFINITION", "Capability loses names inputs with a text, true or false");
    copy.loses = Object.freeze({ ...copy.loses });
  }
  if (copy.localWhen !== undefined) {
    if (copy.risk !== "outward" || !copy.localWhen || typeof copy.localWhen !== "object" || Array.isArray(copy.localWhen) || !Object.keys(copy.localWhen).length || Object.values(copy.localWhen).some((value) => ![true, false, "not on"].includes(value))) throw contractError("INVALID_DEFINITION", "Capability localWhen names yes/no inputs of an outward command with true, false or \"not on\"");
    copy.localWhen = Object.freeze({ ...copy.localWhen });
  }
  if (copy.sameAction !== undefined) {
    if (!copy.sameAction || typeof copy.sameAction !== "object" || Array.isArray(copy.sameAction) || Object.values(copy.sameAction).some((why) => typeof why !== "string" || why.trim().length < 20)) throw contractError("INVALID_DEFINITION", "Capability sameAction gives a reason for each RPC method it names");
    copy.sameAction = Object.freeze({ ...copy.sameAction });
  }
  if (kind === "state" && (copy.private !== undefined || copy.returns !== undefined || copy.intents !== undefined)) {
    const problem = stateDeclarationProblem(copy);
    if (problem) throw contractError("INVALID_DEFINITION", `State ${copy.id}: ${problem}`);
    if (typeof copy.private === "object") copy.private = Object.freeze({ ...copy.private });
  }
  if (kind === "command" && copy.returns !== undefined && copy.returns !== "own") throw contractError("INVALID_DEFINITION", "Capability returns may only be \"own\"");
  if (copy.agent !== undefined && copy.agent !== false) throw contractError("INVALID_DEFINITION", "Capability agent may only be false");
  if (copy.risk !== undefined && !DECLARED_RISKS.has(copy.risk)) throw contractError("INVALID_DEFINITION", "Capability risk must be read, local-write, outward, destructive or privileged");
  if (copy.risk !== undefined && copy.risk !== "local-write" && copy.everyday) throw contractError("INVALID_DEFINITION", "An everyday command is a local change; it cannot also be outward or worse");
  if (kind === "command" && !copy.inputSchema) throw contractError("INVALID_SCHEMA", "Command input schema required");
  if (kind === "state" && !copy.inputSchema) copy.inputSchema = EMPTY_INPUT;
  copy.inputSchema = schemaSnapshot(copy.inputSchema);
  if (new TextEncoder().encode(JSON.stringify(copy.inputSchema)).length > 65_536) {
    throw contractError("INVALID_SCHEMA", "Schema exceeds 64KiB");
  }
  const definition = Object.freeze({ kind, metadata: Object.freeze(copy), callback });

  const invoke = function (input = {}, options = {}) {
    const binding = bindings.get(invoke);
    if (binding?.closed) throw contractError("CONTRACT_CLOSED", "Component capability is closed");
    if (!binding || binding.owner !== this) throw contractError("COMMAND_NOT_REGISTERED", "Capability is not registered on this component");
    if (kind === "command") return binding.contract.execute(copy.id, input, options);
    return binding.contract.read(copy.id, input).value;
  };
  definitions.set(invoke, definition);
  return invoke;
}

/** Callable command field; execution always enters the existing contract. */
export function command(metadata, execute) { return define("command", metadata, execute); }

/** Synchronous deliberate state query; empty input is the default schema. */
export function state(metadata, read) { return define("state", metadata, read); }

export function hasComponentCapabilities(owner) {
  return Object.values(Object.getOwnPropertyDescriptors(owner)).some(descriptor =>
    typeof descriptor.value === "function" && definitions.has(descriptor.value));
}

/** SDK-internal: initialize after derived fields exist, never in the constructor.
 * The caller supplies the already-resolved component scope's execution engine.
 * This function does not select controllers, flatten scopes, or create engines.
 */
export function mountComponentCapabilities(owner, contract) {
  if (!owner || typeof owner !== "object" || !contract?.commands || !contract?.states
    || typeof contract.addFeature !== "function" || contract.destroyed) {
    throw contractError("INVALID_DEFINITION", "Live component and execution scope required");
  }
  const fields = [];
  const ids = new Set();
  for (const [field, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(owner))) {
    const callable = descriptor.value;
    const definition = typeof callable === "function" && definitions.get(callable);
    if (!definition) continue;
    const id = definition.metadata.id;
    if (ids.has(id) || contract.commands.has(id) || contract.states.has(id)) {
      throw contractError("DUPLICATE_ID", `Duplicate capability in component scope: ${id}`);
    }
    if (bindings.has(callable)) throw contractError("INVALID_DEFINITION", "Capability function cannot be mounted twice");
    ids.add(id);
    fields.push({ field, callable, definition });
  }
  const commands = [];
  const states = [];
  const callbackFor = callback => (...args) => callback.apply(owner, args);
  const leaseFor = callback => (...args) => {
    if (lease.closed) throw contractError("CONTRACT_CLOSED", "Component capability is closed");
    const outcome = callback.apply(owner, args);
    if (outcome?.then) return Promise.resolve(outcome).then(value => {
      if (lease.closed) throw contractError("CONTRACT_CLOSED", "Component capability closed during execution");
      return value;
    });
    return outcome;
  };
  const lease = { owner, contract, closed: false };
  const subscriptions = [];
  for (const { definition } of fields) {
    const metadata = definition.metadata;
    if (definition.kind === "command") {
      commands.push({ ...metadata, execute: leaseFor(definition.callback),
        ...(metadata.enabled ? { enabled: leaseFor(metadata.enabled) } : {}),
        ...(metadata.verify ? { verify: leaseFor(metadata.verify) } : {}) });
    } else {
      states.push({ ...metadata, read: leaseFor(definition.callback),
        ...(metadata.subscribe ? { subscribe: notify => {
          const guardedNotify = () => { if (!lease.closed) notify(); };
          const cleanup = callbackFor(metadata.subscribe)(guardedNotify);
          if (typeof cleanup !== "function") throw contractError("INVALID_DEFINITION", "State subscription must return cleanup");
          subscriptions.push(cleanup);
          return () => {};
        } } : {}) });
    }
  }

  // The engine validates the entire schema/definition batch. Roll back only
  // this mount if a subscription throws; existing scope capabilities survive.
  const priorCleanupCount = contract.cleanups.length;
  try {
    if (fields.length) contract.addFeature({ id: owner.constructor?.name || "component", commands, states });
  } catch (error) {
    lease.closed = true;
    for (const id of ids) { contract.commands.delete(id); contract.states.delete(id); }
    contract.cleanups.splice(priorCleanupCount);
    for (const cleanup of subscriptions.splice(0).reverse()) {
      try { cleanup(); } catch (cleanupError) { owner.log?.warn?.("Capability subscription rollback failed", { code: cleanupError?.code || "CLEANUP_FAILED" }); }
    }
    throw error;
  }
  for (const { callable } of fields) bindings.set(callable, lease);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    lease.closed = true;
    // Retained public functions must not retain the owner or execution scope.
    for (const { callable } of fields) bindings.set(callable, { closed: true });
    for (const definition of commands) {
      if (contract.commands.get(definition.id)?.execute === definition.execute) contract.commands.delete(definition.id);
    }
    for (const definition of states) {
      if (contract.states.get(definition.id)?.read === definition.read) contract.states.delete(definition.id);
    }
    for (const dispose of subscriptions.splice(0).reverse()) {
      try { dispose(); } catch (error) { owner.log?.warn?.("Capability subscription cleanup failed", { code: error?.code || "CLEANUP_FAILED" }); }
    }
    const cleanupIndex = contract.cleanups.indexOf(cleanup);
    if (cleanupIndex >= 0) contract.cleanups.splice(cleanupIndex, 1);
  };
  contract.cleanups.push(cleanup);
  return cleanup;
}
