const OPERATIONS = new Set(["type", "properties", "required", "additionalProperties", "items", "maxItems", "maxLength", "minimum", "maximum", "enum"]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);
const MAX_BYTES = 65_536;

export function contractError(code, message) {
  return Object.assign(new Error(message), { code });
}

function jsonCopy(value) {
  let text;
  try {
    text = JSON.stringify(value, (_key, item) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Non-finite number");
      if (["function", "symbol", "bigint", "undefined"].includes(typeof item)) throw new Error("Non-JSON value");
      return item;
    });
  } catch { throw contractError("INVALID_PAYLOAD", "Contract values must be serializable JSON"); }
  if (!text || new TextEncoder().encode(text).length > MAX_BYTES) throw contractError("INVALID_PAYLOAD", "Contract payload exceeds 64KiB");
  return JSON.parse(text);
}

function validateSchema(schema, depth = 0) {
  if (!schema || depth > 12 || !TYPES.has(schema.type)) throw contractError("INVALID_SCHEMA", "A bounded typed schema is required");
  for (const key of Object.keys(schema)) if (!OPERATIONS.has(key)) throw contractError("INVALID_SCHEMA", `Unsupported schema keyword: ${key}`);
  if (schema.enum && (!Array.isArray(schema.enum) || !schema.enum.length)) throw contractError("INVALID_SCHEMA", "enum must be a nonempty array");
  for (const key of ["maxLength", "maxItems"]) if (schema[key] !== undefined && (!Number.isInteger(schema[key]) || schema[key] < 0)) throw contractError("INVALID_SCHEMA", `Invalid ${key}`);
  for (const key of ["minimum", "maximum"]) if (schema[key] !== undefined && !Number.isFinite(schema[key])) throw contractError("INVALID_SCHEMA", `Invalid ${key}`);
  if (schema.minimum > schema.maximum) throw contractError("INVALID_SCHEMA", "Invalid numeric range");
  if (schema.type === "object") {
    if (schema.additionalProperties !== false) throw contractError("INVALID_SCHEMA", "Objects must reject unknown properties");
    for (const child of Object.values(schema.properties || {})) validateSchema(child, depth + 1);
    if (schema.required && (!Array.isArray(schema.required) || schema.required.some(key => !Object.hasOwn(schema.properties || {}, key)))) throw contractError("INVALID_SCHEMA", "Invalid required properties");
  }
  if (schema.type === "array") {
    if (schema.maxItems === undefined) throw contractError("INVALID_SCHEMA", "Arrays require maxItems");
    validateSchema(schema.items, depth + 1);
  }
}

/** Checks input against a command/state schema. The error names the field and what was wrong
 * (a bare "does not match the schema" left the Assistant guessing twice). */
export function validateContractInput(value, schema, depth = 0, at = "input") {
  const fail = (why) => { throw contractError("INVALID_COMMAND_INPUT", `Input does not match the command/state schema: ${at} ${why}`); };
  if (depth > 12) fail("is nested too deeply");
  const type = schema.type;
  const shown = (v) => { const t = JSON.stringify(v); return t && t.length > 60 ? `${t.slice(0, 57)}...` : t; };
  if (type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) fail("must be an object");
    const allowed = Object.keys(schema.properties || {});
    const unknown = Object.keys(value).filter(key => !Object.hasOwn(schema.properties || {}, key));
    if (unknown.length) fail(`has unknown ${unknown.length > 1 ? "fields" : "field"} ${unknown.join(", ")}; allowed: ${allowed.join(", ") || "none"}`);
    const missing = (schema.required || []).filter(key => !Object.hasOwn(value, key));
    if (missing.length) fail(`is missing required ${missing.join(", ")}`);
    for (const [key, item] of Object.entries(value)) validateContractInput(item, schema.properties[key], depth + 1, `${at}.${key}`);
  } else if (type === "array") {
    if (!Array.isArray(value)) fail("must be an array");
    if (value.length > schema.maxItems) fail(`has more than ${schema.maxItems} items`);
    value.forEach((item, index) => validateContractInput(item, schema.items, depth + 1, `${at}[${index}]`));
  } else if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) fail(`must be ${type === "integer" ? "a whole number" : "a number"}, not ${shown(value)}`);
    if (schema.minimum !== undefined && value < schema.minimum) fail(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`must be at most ${schema.maximum}`);
  } else if (type === "string") {
    if (typeof value !== "string") fail(`must be text, not ${shown(value)}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`is longer than ${schema.maxLength} characters`);
  } else if (typeof value !== "boolean") fail(`must be true or false, not ${shown(value)}`);
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) fail(`must be one of ${schema.enum.map(shown).join(", ")}`);
}

/** Feature-owned capabilities; transport and rendering framework independent. */
export class ApplicationContract {
  constructor() {
    this.commands = new Map();
    this.states = new Map();
    this.listeners = new Set();
    this.cleanups = [];
    this.journal = [];
    this.sequence = 0;
    this.incarnation = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
    this.busy = false;
    this.destroyed = false;
  }

  addFeature({ id, commands = [], states = [] }) {
    if (this.destroyed) throw contractError("CONTRACT_CLOSED", "Contract closed");
    const seen = new Set([...this.commands.keys(), ...this.states.keys()]);
    for (const definition of [...commands, ...states]) {
      if (!/^[a-z][a-z0-9.-]+$/.test(definition.id) || seen.has(definition.id) || ["app.state.read", "app.events.read"].includes(definition.id)) throw contractError("DUPLICATE_ID", `Invalid/duplicate capability: ${definition.id}`);
      seen.add(definition.id);
      validateSchema(definition.inputSchema);
      if (typeof definition.description !== "string" || !definition.description.trim()) throw contractError("INVALID_DEFINITION", "Description required");
    }
    for (const definition of commands) {
      if (typeof definition.execute !== "function" || (definition.timeoutMs !== undefined && (!Number.isInteger(definition.timeoutMs) || definition.timeoutMs < 1 || definition.timeoutMs > 30_000))) throw contractError("INVALID_DEFINITION", "Invalid executor/deadline");
    }
    for (const definition of states) if (typeof definition.read !== "function") throw contractError("INVALID_DEFINITION", "State reader required");
    for (const definition of commands) this.commands.set(definition.id, { ...definition, featureId: id });
    for (const definition of states) {
      this.states.set(definition.id, { ...definition, featureId: id });
      if (definition.subscribe) this.cleanups.push(definition.subscribe(() => this.notify(definition.id)));
    }
  }

  describe() {
    const describe = (items, kind) => [...items.values()].map(item => ({ id: item.id, featureId: item.featureId, description: item.description,
      inputSchema: jsonCopy(item.inputSchema), kind, verification: typeof item.verify === "function", enabled: kind === "query" || !item.enabled || item.enabled() !== false }));
    return { schemaVersion: 1, commands: describe(this.commands, "command"), states: describe(this.states, "query") };
  }

  /** `actor`: "assistant" or "automation" when an agent reads or runs it, null for the person in the window. */
  read(id, input = {}, { actor = null } = {}) {
    if (this.destroyed) throw contractError("CONTRACT_CLOSED", "Contract closed");
    const definition = this.states.get(id);
    if (!definition) throw contractError("STATE_NOT_FOUND", `Unknown state: ${id}`);
    // Closed until the state says what it holds: silence is never "not private".
    if (actor && (definition.private === undefined || definition.returns === undefined)) throw contractError("STATE_NOT_FOR_AGENTS", `${id} doesn't say what it holds, so an agent can't read it. Use the app's commands.`);
    const args = jsonCopy(input);
    validateContractInput(args, definition.inputSchema);
    const value = definition.read(args, { actor });
    if (value?.then) throw contractError("INVALID_STATE", "State readers must be synchronous; use a command for async queries");
    return { incarnation: this.incarnation, sequence: this.sequence, stateId: id, value: jsonCopy(value) };
  }

  async execute(id, input = {}, { signal, actor = null } = {}) {
    if (this.destroyed) throw contractError("CONTRACT_CLOSED", "Contract closed");
    const definition = this.commands.get(id);
    if (!definition) throw contractError("COMMAND_NOT_FOUND", `Unknown command: ${id}`);
    const args = jsonCopy(input);
    validateContractInput(args, definition.inputSchema);
    if (signal?.aborted) throw contractError("CANCELLED", "Command cancelled before dispatch");
    if (definition.enabled?.() === false) throw contractError("CONTROL_NOT_ACTIONABLE", `Unavailable: ${id}`);
    const exclusive = definition.overlaps !== true;
    if (exclusive && this.busy) throw contractError("COMMAND_BUSY", "Previous command has not settled");
    if (exclusive) this.busy = true;
    const abort = new AbortController();
    let timer;
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => { abort.abort(); reject(contractError("CANCELLED", "Command cancelled; effects may already exist")); };
      signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => { abort.abort(); reject(contractError("COMMAND_TIMEOUT", "Command deadline exceeded; effects may already exist")); }, definition.timeoutMs || 10_000);
    });
    const work = Promise.resolve().then(async () => {
      try {
        if (abort.signal.aborted) throw contractError("CANCELLED", "Command cancelled before execution");
        const result = jsonCopy((await definition.execute(args, { signal: abort.signal, actor })) ?? null);
        if (abort.signal.aborted || this.destroyed) throw contractError("CANCELLED", "Command cancelled/closed before verification");
        const evidence = definition.verify ? jsonCopy(await definition.verify(args, result, { signal: abort.signal, actor })) : null;
        if (abort.signal.aborted || this.destroyed) throw contractError("CANCELLED", "Command cancelled/closed during verification");
        const verification = evidence === null ? { supported: false } : { supported: true, passed: evidence === true || evidence?.passed === true, ...(evidence?.pending === true ? { pending: true } : {}), evidence };
        if (verification.supported && !verification.passed) throw contractError("VERIFICATION_FAILED", `Verification failed: ${id}`);
        return { result, verification };
      } finally { if (exclusive) this.busy = false; }
    });
    try { return await Promise.race([work, cancelled]); }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
  }

  notify(stateId) {
    if (this.destroyed) return;
    const event = { incarnation: this.incarnation, sequence: ++this.sequence, type: "state.changed", stateId };
    this.journal.push(event);
    if (this.journal.length > 128) this.journal.shift();
    for (const listener of this.listeners) { try { listener({ ...event }); } catch { /* Observer failure cannot corrupt the model. */ } }
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  events({ after = 0, limit = 32, incarnation = this.incarnation } = {}) {
    if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 128) throw contractError("INVALID_COMMAND_INPUT", "Invalid event cursor/limit");
    const gap = incarnation !== this.incarnation || after > this.sequence || after < (this.journal[0]?.sequence || 1) - 1;
    const events = gap ? [] : this.journal.filter(event => event.sequence > after).slice(0, limit);
    return { incarnation: this.incarnation, sequence: this.sequence, nextCursor: events.at(-1)?.sequence ?? after, gap, events: jsonCopy(events) };
  }

  connectUi(controller, context = {}) {
    if (!controller) return () => {};
    const cleanups = [];
    const connect = definition => cleanups.push(controller.registerCommand({ ...definition, ...context }));
    try {
      for (const definition of this.commands.values()) connect({ ...definition, disabled: () => definition.enabled?.() === false,
        run: (input, by) => this.execute(definition.id, input, { actor: by?.actor }),
        // Evidence "result" means the command's own result is the proof (a click reports
        // what it clicked and the page after); without this the step read as unverified.
        ...(definition.verify ? { verify: (_input, outcome) => outcome.verification.pending ? { passed: true, pending: true } : outcome.verification.passed }
          : definition.evidence === "result" ? { verify: (_input, outcome) => ({ passed: outcome?.result != null, scope: "command-result" }) } : {}) });
      connect({ id: "app.state.read", name: "Read feature state", stateIds: [...this.states.keys()].sort(), run: (input, by) => this.read(input?.id, input?.input ?? {}, { actor: by?.actor }),
        verify: (_input, answer) => ({ passed: answer?.value !== undefined, scope: "state-read" }) });
      connect({ id: "app.events.read", name: "Read bounded state-change notifications", run: input => this.events(input) });
    } catch (error) { for (const cleanup of cleanups.reverse()) cleanup(); throw error; }
    const cleanup = () => { for (const dispose of cleanups.splice(0)) dispose(); };
    this.cleanups.push(cleanup);
    return cleanup;
  }

  bind(root, { onError } = {}) {
    if (typeof onError !== "function") throw contractError("INVALID_DEFINITION", "UI binding requires an error handler");
    const click = event => {
      const element = event.target.closest?.("[data-command]");
      if (!element || !root.contains(element) || element.disabled || element.dataset.agentCommandBound) return;
      event.preventDefault();
      let input = {};
      try { if (element.dataset.commandInput) input = JSON.parse(element.dataset.commandInput); }
      catch (error) { onError(error); return; }
      this.execute(element.dataset.command, input).catch(onError);
    };
    root.addEventListener("click", click);
    const cleanup = () => root.removeEventListener("click", click);
    this.cleanups.push(cleanup);
    return cleanup;
  }

  destroy() {
    this.destroyed = true;
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup?.();
    this.listeners.clear();
    this.journal = [];
  }
}
