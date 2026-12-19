// What the validator knows about a `do` step's command, from the same sources the
// Assistant's os tool uses: the command packs (zod argument schemas), the agent catalogue (ids,
// risks, JSON inputs) and the live RPC registry (each RPC's own zod schema).

/** Commands a workflow names another way. */
const INSTEAD = Object.freeze({
  "rpc call": 'name the RPC itself: "do": "rpc:Class.method"',
  do: 'name the entry itself: "do": "rpc:Class.method" or "setting:group.key"',
  find: "find commands while writing the workflow, not in it",
  caps: "list commands while writing the workflow, not in it",
});

/**
 * @param {object} deps
 * @param {import("../commands/CommandRegistry.js").CommandRegistry} deps.commands
 * @param {(method: string) => Promise<object|null>} [deps.rpcSchema]  the RPC's zod schema, or null when unknown
 * @returns {(cmd: string) => Promise<object>} commandInfo for validateWorkflow
 */
export function commandInfoFrom({ commands, rpcSchema = async () => null }) {
  const catalogue = commands.catalogue;
  const zodCheck = (schema) => async (args, { dynamicKeys = new Set() } = {}) => {
    if (!schema?.safeParse) return [];
    const checked = schema.safeParse(args);
    if (checked.success) return [];
    // A value only known at run time is checked there; here only its presence counts.
    return checked.error.issues
      .filter((issue) => !dynamicKeys.has(String(issue.path[0])))
      .map((issue) => `${issue.path.join(".") || "(args)"}: ${issue.message}`);
  };

  const fromPack = (path) => {
    const command = commands.commands.get(path);
    const entry = catalogue?.byId ? catalogue.get(`cmd:${path}`) : null;
    if (command.namespace === "shell") return { exists: true, id: path, useScript: true };
    return {
      exists: true, id: path,
      risk: entry?.risk || command.risk || "local-write",
      agent: entry?.agent,
      usage: commands.usage(path),
      checkArgs: zodCheck(command.args),
    };
  };

  return async function commandInfo(cmd) {
    const text = String(cmd || "").trim();
    if (INSTEAD[text]) return { exists: false, error: INSTEAD[text] };
    if (catalogue) await catalogue.load().catch(() => null); // risks and agent marks; packs still work without it
    const parsed = commands.parse(text);
    if (parsed.path && !parsed.rest.length && !Object.keys(parsed.flags).length && !parsed.help) return fromPack(parsed.path);
    if (parsed.path) return { exists: false, error: `write only the command ("${parsed.path}") in "do" and its inputs in "args"` };
    if (!catalogue?.byId) return { exists: false, error: "the agent catalogue is not installed" };
    const ref = commands.entryRef(text);
    const entry = ref ? catalogue.get(ref.id) : null;
    if (!entry) {
      const near = catalogue.find(text.replace(/^(rpc|cmd|app|setting|ui|guide):/u, ""), { limit: 4, guides: 0 }).entries.map((e) => e.id);
      return { exists: false, didYouMean: near };
    }
    if (entry.kind === "guide" || entry.source === "guide") return { exists: false, error: "that is a guide, not a command" };
    if (entry.source === "ui-control") return { exists: false, error: "UI controls are driven live, not from workflows" };
    if (entry.source === "command") return fromPack(entry.id.slice(4));
    const base = { exists: true, id: entry.id, agent: entry.agent, risk: entry.risk || "local-write" };
    if (entry.source === "rpc") {
      const schema = await rpcSchema(entry.id.slice(4)).catch(() => null);
      return { ...base, usage: entry.schema || "the RPC's parameters (caps)", checkArgs: zodCheck(schema) };
    }
    if (entry.source === "setting") {
      // With no value a setting step reads it.
      return { ...base, riskFor: (args) => (args?.value === undefined && !Object.keys(args || {}).length ? "read" : base.risk),
        usage: JSON.stringify(entry.input || { value: "..." }), checkArgs: async (args, opts) => jsonCheck(entry.input?.type === "object" ? entry.input : { type: "object", properties: { value: entry.input || {} } }, args, opts) };
    }
    return { ...base, usage: JSON.stringify(entry.input || {}), checkArgs: async (args, opts) => (entry.input ? jsonCheck(entry.input.type === "object" ? entry.input : { type: "object", properties: { value: entry.input } }, args, opts) : []) };
  };
}

/** A small JSON-schema check: required keys, unknown keys, and plain types and enums. */
export function jsonCheck(schema, value, { dynamicKeys = new Set() } = {}) {
  const problems = [];
  if (!schema || schema.type !== "object" || !value || typeof value !== "object") return problems;
  const props = schema.properties || {};
  for (const key of schema.required || []) if (value[key] === undefined) problems.push(`${key}: Required`);
  if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!(key in props)) problems.push(`${key}: not an input of this command (inputs: ${Object.keys(props).join(", ") || "none"})`);
  for (const [key, item] of Object.entries(value)) {
    const spec = props[key];
    if (!spec || dynamicKeys.has(key) || item === undefined) continue;
    const type = spec.type;
    const actual = Array.isArray(item) ? "array" : item === null ? "null" : typeof item;
    const ok = !type || (Array.isArray(type) ? type : [type]).some((t) => (t === "integer" ? Number.isInteger(item) : t === actual));
    if (!ok) problems.push(`${key}: expected ${Array.isArray(type) ? type.join(" or ") : type}, received ${actual}`);
    else if (spec.enum && !spec.enum.some((option) => JSON.stringify(option) === JSON.stringify(item))) problems.push(`${key}: expected one of ${spec.enum.map((o) => JSON.stringify(o)).join(", ")}`);
  }
  return problems;
}
