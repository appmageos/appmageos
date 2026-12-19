import { canonicalJson, digestOf } from "./AutomationCatalogService.js";

export class AutomationActionRegistrationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AutomationActionRegistrationError";
    this.code = code;
    this.details = details;
  }
}

const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{2,239}$/u;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/u;
const ADAPTERS = new Set(["service", "semantic-ui", "os", "accessibility"]);

function normalize(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler registration must be an object");
  const namespace = input.namespace || "system";
  if (namespace !== "system") throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Executable first-party handlers must use the immutable system namespace");
  if (!IDENTIFIER.test(input.id || "")) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler ID is invalid");
  if (!VERSION.test(input.version || "")) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler version is invalid");
  if (!ADAPTERS.has(input.adapter)) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler adapter is invalid");
  if (typeof input.target !== "string" || input.target.length < 1 || input.target.length > 500) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler target is invalid");
  if (!Array.isArray(input.capabilities) || !input.capabilities.every(item => IDENTIFIER.test(item))) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler capabilities are invalid");
  if (typeof input.revision !== "string" || input.revision.length < 1 || input.revision.length > 120) throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler revision is required");
  if (typeof input.run !== "function") throw new AutomationActionRegistrationError("INVALID_ACTION_HANDLER", "Action handler run function is required");
  const identity = Object.freeze({
    namespace,
    id: input.id,
    version: input.version,
    adapter: input.adapter,
    target: input.target,
    capabilities: Object.freeze([...new Set(input.capabilities)].sort()),
    revision: input.revision
  });
  return Object.freeze({ ...identity, fingerprint: digestOf(canonicalJson(identity)), run: input.run });
}

export default class AutomationActionRegistry {
  constructor(initial = []) {
    this.entries = new Map();
    this.generation = 0;
    for (const descriptor of initial) this.register(descriptor);
  }

  static key(subject) { return `${subject.namespace || "system"}:${subject.id}@${subject.version}`; }

  register(input) {
    const entry = normalize(input);
    const key = AutomationActionRegistry.key(entry);
    if (this.entries.has(key)) throw new AutomationActionRegistrationError("DUPLICATE_ACTION_HANDLER", `Action handler is already registered: ${key}`);
    this.entries.set(key, entry);
    this.generation += 1;
    let active = true;
    return () => {
      if (!active || this.entries.get(key) !== entry) return false;
      active = false;
      this.entries.delete(key);
      this.generation += 1;
      return true;
    };
  }

  resolve(subject) { return this.entries.get(AutomationActionRegistry.key(subject)) || null; }
  list() { return [...this.entries.values()].map(({ run: _run, ...entry }) => entry).sort((left, right) => AutomationActionRegistry.key(left).localeCompare(AutomationActionRegistry.key(right))); }
  capabilities() { return [...new Set(this.list().flatMap(entry => entry.capabilities))].sort(); }
  get size() { return this.entries.size; }
}
