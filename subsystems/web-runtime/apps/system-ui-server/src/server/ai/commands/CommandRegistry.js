// The command set the Assistant's `os` tool runs, and (step 5) the one os-cfg runs.
// Modelled on AppBuilder's AICommandManager (framework/src/server/core/AICommandManager.js):
// namespaces of commands, each with a one-line description, a zod schema for its arguments,
// a risk class and examples; discovery through help / --help / search arrives as tool results,
// so the model's tool list never changes inside a conversation (the provider's prompt cache
// holds). A command either runs natively (`run`) or translates (`to`) into an operation the
// tool loop already knows -- a legacy tool call or an RPC -- so the existing permission,
// approval, sandbox and event machinery decides and runs it unchanged.
import { commandIndex, rank } from "./CommandMatcher.js";
import { EFFECTS } from "./effects.js";
import { positionalsFor, readFlags } from "./cli/CliGroup.js";
import { zodToJsonSchema } from "zod-to-json-schema";

const MAX_INLINE_CHARS = 16_000;
const MAX_REFS = 50;
const OUTLINE_CHARS = 4_000;

/** "a.b.0.c" into a value. */
function pick(value, path) {
  return String(path).split(".").filter(Boolean).reduce((v, k) => (v == null ? undefined : v[Array.isArray(v) && /^\d+$/u.test(k) ? Number(k) : k]), value);
}

function keysOf(value) {
  return value && typeof value === "object" ? Object.keys(value).slice(0, 40) : [];
}

const PAGE_FIELDS = ["id", "name", "title", "label", "displayName", "status", "path", "appId", "state", "type"];
const PAGE_ITEMS = 40;
/** The first list in a stored result (itself, .result, .data, .data.items, .items...), as a page
 * of each item's main fields; null when there is no list. */
export function compactPage(value) {
  const lists = [value, value?.result, value?.data, value?.data?.items, value?.items, value?.result?.items];
  const list = lists.find((l) => Array.isArray(l));
  if (!list) return null;
  const items = list.slice(0, PAGE_ITEMS).map((item) => {
    if (!item || typeof item !== "object") return item;
    const kept = Object.fromEntries(PAGE_FIELDS.filter((k) => item[k] !== undefined && typeof item[k] !== "object").map((k) => [k, item[k]]));
    return Object.keys(kept).length ? kept : outlineOf(item, { depth: 1, items: 1, text: 80 });
  });
  return { items, total: list.length, shown: items.length,
    ...(list.length > items.length ? { hint: 'More: read it again with "view":{"search":"<words>"} or {"path":"..."}.' } : {}) };
}

/** A small, deterministic outline of a large value. */
export function outlineOf(value, { depth = 3, items = 3, text = 300 } = {}, level = 0) {
  if (typeof value === "string") return value.length > text ? `${value.slice(0, text)}… (${value.length} chars)` : value;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    if (level >= depth) return `[${value.length} items]`;
    const first = value.slice(0, items).map((v) => outlineOf(v, { depth, items, text }, level + 1));
    return value.length > items ? { count: value.length, first } : first;
  }
  if (level >= depth) return `{${Object.keys(value).slice(0, 12).join(", ")}${Object.keys(value).length > 12 ? ", …" : ""}}`;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, outlineOf(v, { depth, items, text }, level + 1)]));
}
const DEFAULT_LIST_LIMIT = 50;

/** A pack: `{ namespace, description, docs?, commands: { "<name>": CommandDef } }`.
 * CommandDef: `{ description, args?: ZodObject, positional?: string[], examples?: [{cmd, args?}],
 *   docs?, risk?, words?: { <input>: { <what people say>: value | (args) => value } },
 *   aliases?: { <another name for an input>: <the input> },
 *   flags?: the command's declared flags (cli/CliGroup.js, flagsOf), json?: its inputs typed as JSON,
 *   to?(args, ctx) -> {tool, args} | {rpc, params}, run?(args, ctx) -> result }`.
 * `words` maps the person's (and the model's) words for an enum input onto its value ("web app"
 * -> app); a function decides from the other inputs and answers undefined when it can't. */
export function definePack(pack) {
  if (!pack?.namespace || !pack.commands) throw new Error("A command pack needs a namespace and commands.");
  return { ...pack, __commandPack: true };
}

export function tokenize(input) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/gu;
  let m;
  while ((m = re.exec(String(input || "")))) tokens.push(m[1] !== undefined ? m[1].replace(/\\(.)/gu, "$1") : (m[2] ?? m[3]));
  return tokens;
}

const camel = (flag) => flag.replace(/-([a-z])/gu, (_, c) => c.toUpperCase());

/** "calendar *" matches every calendar command; "agent subagents *" a group; "*" everything. */
export function grantMatches(pattern, path) {
  if (pattern === "*" || pattern === path) return true;
  if (pattern.endsWith(" *")) return path === pattern.slice(0, -2) || path.startsWith(pattern.slice(0, -1));
  return false;
}

/** Whether grants allow a command ("!pattern" takes it back out; "~pattern" grants it unlisted). */
export function isGranted(path, grants = ["*"]) {
  if (grants.some((pattern) => pattern.startsWith("!") && grantMatches(pattern.slice(1), path))) return false;
  return grants.some((pattern) => !pattern.startsWith("!") && grantMatches(pattern.replace(/^~/u, ""), path));
}

function unwrap(schema) {
  let s = schema;
  while (s?._def?.innerType || s?._def?.schema) s = s._def.innerType || s._def.schema;
  return s;
}

function typeName(schema) {
  const s = unwrap(schema);
  const t = s?._def?.typeName || "";
  if (t === "ZodEnum") return s._def.values.join("|");
  if (t === "ZodArray") return `${typeName(s._def.type)}[]`;
  return { ZodString: "text", ZodNumber: "number", ZodBoolean: "flag", ZodObject: "object", ZodRecord: "object", ZodAny: "any", ZodUnknown: "any" }[t] || "value";
}

function isOptional(schema) {
  return typeof schema?.isOptional === "function" ? schema.isOptional() : false;
}

function hasDefault(schema) {
  let s = schema;
  while (s?._def) { if (s._def.typeName === "ZodDefault") return true; s = s._def.innerType || s._def.schema; }
  return false;
}

/** CLI-style strings arrive for numbers and flags ("--limit 5"); coerce them to the schema's type. */
function coerce(shape, args) {
  const out = { ...args };
  // One of a list under its singular name: files read {path} when it takes paths (2026-12-08
  // test laptop scene 8, g.make.subscriptions: refused "paths: Invalid input" twice). A key the command
  // does not take whose plural it does, not given, is that list (the app-command path does the same).
  if (shape) for (const key of Object.keys(out)) {
    const plural = `${key}s`;
    if (!(key in shape) && plural in shape && out[plural] === undefined) { out[plural] = out[key]; delete out[key]; }
  }
  for (const [key, value] of Object.entries(out)) {
    const t = unwrap(shape?.[key])?._def?.typeName;
    // "controls set volume" with value 20 (a number) failed "Expected string" and the
    // volume stayed (2026-12-07 test laptop, g.chain3.evening): a number or yes/no said for a text
    // field is that text.
    if ((typeof value === "number" || typeof value === "boolean") && (t === "ZodString" || t === "ZodEnum")) { out[key] = String(value); continue; }
    if (typeof value !== "string") continue;
    // An enum value said in another case ("App", "WIDGET") is that value.
    if (t === "ZodEnum") {
      const values = unwrap(shape[key])._def.values;
      const same = values.find((v) => typeof v === "string" && v.toLowerCase() === value.trim().toLowerCase());
      if (same !== undefined) out[key] = same;
      continue;
    }
    if (t === "ZodNumber" && value.trim() !== "" && Number.isFinite(Number(value))) out[key] = Number(value);
    else if (t === "ZodBoolean" && (value === "true" || value === "false")) out[key] = value === "true";
    else if (t === "ZodArray") out[key] = value.split(",").map((v) => v.trim()).filter(Boolean);
  }
  return out;
}

/** Inputs typed as JSON in the command line, parsed as os-cfg parses them; what is not JSON is left for the schema to judge. */
function fromJson(names, typed) {
  const out = { ...typed };
  for (const name of names || []) if (typeof out[name] === "string") try { out[name] = JSON.parse(out[name]); } catch { /* the schema says what is wrong with it */ }
  return out;
}

/** The command's own words for its enum inputs (CommandDef.words), applied to what was said. */
/** An input given under another name the command knows (`aliases`, e.g. the RPC's own field name) goes under its own
 * name, unless that was given too (b2 on default 2026-12-11: "calendar update" given startAtUtc/endAtUtc, the event's
 * own field names, was refused and the model needed a second call). */
function applyAliases(aliases, args) {
  if (!aliases) return args;
  const out = { ...args };
  for (const [other, own] of Object.entries(aliases)) {
    if (!Object.hasOwn(out, other)) continue;
    if (out[own] === undefined) out[own] = out[other];
    delete out[other];
  }
  return out;
}

function applyWords(words, args) {
  if (!words) return args;
  const out = { ...args };
  for (const [key, map] of Object.entries(words)) {
    const said = typeof out[key] === "string" ? out[key].trim().toLowerCase().replace(/[\s_]+/gu, " ") : null;
    if (!said || !Object.hasOwn(map, said)) continue;
    const value = typeof map[said] === "function" ? map[said](out) : map[said];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** An app command's JSON-schema input with scalars made to fit: a number or boolean where text is
 * expected becomes that text, a numeric string where a number is expected that number. */
export function matchSchemaScalars(schema, value) {
  if (!schema || value === null || value === undefined) return value;
  if (schema.type === "string" && (typeof value === "number" || typeof value === "boolean")) return String(value);
  if ((schema.type === "number" || schema.type === "integer") && typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  if (schema.type === "boolean" && (value === "true" || value === "false")) return value === "true";
  if (schema.type === "array" && Array.isArray(value) && schema.items) return value.map((item) => matchSchemaScalars(schema.items, item));
  if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value) && schema.properties) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, schema.properties[k] ? matchSchemaScalars(schema.properties[k], v) : v]));
  }
  return value;
}

/** A JSON object, or one written JS-style ({limit:5, folder:'inbox'}); null when it is neither. */
export function parseLooseObject(text) {
  const attempt = (t) => { try { const v = JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; } };
  return attempt(text) || attempt(text
    .replace(/'([^'\\]*)'/gu, (_, v) => JSON.stringify(v))
    .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/gu, '$1"$2":'));
}

/** One of the person's things, as find and [Named here] show it. */
export function thingLine(t) {
  const where = t.project && t.kind !== "project" ? `, project ${t.project}` : "";
  return `${t.title}: ${t.kind} in ${t.app}${where}, id ${t.id}${t.status ? `, ${t.status}` : ""}`;
}

/** [Named here] -- the thing and the ids of what acts on it, compactly. */
export function namedLine(t) {
  return `${thingLine(t)}${t.actions?.length ? ` (do ${t.actions.join(", ")})` : ""}`;
}

/** Whether a catalogue entry belongs to an area a command names: its RPC class, app or command group ("files": Files, FileManagerRpc). */
export function ofArea(id, area) {
  const name = String(id).replace(/^(rpc|cmd|app|setting):/u, "");
  const owner = (String(id).startsWith("app:") ? name.split(":")[0].split(".").pop() : name.split(/[.: ]/u)[0].replace(/rpc$/iu, "")).toLowerCase();
  const word = area.toLowerCase().replace(/(?<=\w{3})s$/u, "");
  return word.length >= 3 && owner.length >= 3 && (owner.includes(word) || word.includes(owner));
}

export class CommandRegistry {
  constructor({ log = null, catalogue = null } = {}) {
    this.log = log;
    this.catalogue = catalogue; // AgentCatalogue (find, caps, do)
    this.namespaces = new Map(); // name -> { name, description, docs, commands: Set<path> }
    this.commands = new Map(); // path -> command
    this.refs = new Map(); // ref -> { value, threadId }
    this._refSeq = 0;
  }

  register(pack) {
    if (!pack?.__commandPack) throw new Error("Not a command pack (use definePack).");
    const ns = this.namespaces.get(pack.namespace) || { name: pack.namespace, description: pack.description || "", docs: pack.docs || null, reference: pack.reference || "full", commands: new Set() };
    for (const [name, def] of Object.entries(pack.commands)) {
      if (!def.description || (!def.to && !def.run)) throw new Error(`Command ${pack.namespace} ${name} needs a description and a to() or run().`);
      const path = `${pack.namespace} ${name}`;
      // What it does to the system (commands/effects.js), for locks, the change log and shortcuts.
      this.commands.set(path, { ...def, path, namespace: pack.namespace, name, docs: def.docs || pack.docs || null, effects: EFFECTS[path] || null,
        ...(def.catalogue === undefined && pack.catalogue !== undefined ? { catalogue: pack.catalogue } : {}) });
      ns.commands.add(path);
    }
    this.namespaces.set(pack.namespace, ns);
    return this;
  }

  /** Splits "calendar search dentist --limit 3" into the longest registered command path,
   * its positional words and its flags. */
  parse(cmd) {
    const tokens = tokenize(cmd);
    // "ui:arrange" is "ui arrange" (2026-12-07 test laptop: refused as unknown twice).
    if (tokens[0] && /^[a-z]+:[a-z][\w-]*$/u.test(tokens[0]) && !this.commands.has(tokens[0])) {
      const [ns, name] = tokens[0].split(":");
      if (this.commands.has(`${ns} ${name}`)) tokens.splice(0, 1, ns, name);
    }
    // "workflows list" is "workflow list" (2026-12-07 run 170113, g.wf.explain: refused as
    // unknown, and the turn's budget went on lookups): a plural command group is the group.
    if (tokens[1] && /s$/u.test(tokens[0]) && !this.commands.has(`${tokens[0]} ${tokens[1]}`) && this.commands.has(`${tokens[0].slice(0, -1)} ${tokens[1]}`)) tokens[0] = tokens[0].slice(0, -1);
    const words = [];
    let i = 0;
    for (; i < tokens.length && !tokens[i].startsWith("-"); i += 1) words.push(tokens[i]);
    const longest = (from) => {
      for (let n = from.length; n > 0; n -= 1) if (this.commands.has(from.slice(0, n).join(" "))) return n;
      return 0;
    };
    const loose = {}, twice = [];
    const put = (key, value) => {
      const name = command?.aliases?.[key] ?? key;
      if (Object.hasOwn(loose, name) && loose[name] !== value) twice.push(name);
      loose[name] = value;
    };
    let help = false;
    // A flag the command does not declare: an input's own name ("--notify-attendees none"), or refused by name later.
    const other = (token, all, at, out) => {
      if (token === "--help" || token === "-h") { help = true; return at; }
      if (!token.startsWith("--")) { out.words.push(token); return at; }
      const [rawKey, inline] = token.slice(2).split(/=(.*)/su);
      if (rawKey.startsWith("no-")) { put(camel(rawKey.slice(3)), false); return at; }
      if (inline !== undefined) put(camel(rawKey), inline);
      else if (at + 1 < all.length && !all[at + 1].startsWith("--")) { put(camel(rawKey), all[at + 1]); return at + 1; }
      else put(camel(rawKey), true);
      return at;
    };
    // The command is known from the words before the first flag; its own flags say what follows them, as in os-cfg.
    let named = longest(words);
    const command = named ? this.commands.get(words.slice(0, named).join(" ")) : null;
    const read = readFlags(tokens.slice(command ? named : i), command?.flags || new Map(), other, { yesNo: true });
    if (!command) {
      words.push(...read.words);
      named = longest(words);
    }
    const path = command?.path || (named ? words.slice(0, named).join(" ") : null);
    const rest = command ? read.words : path ? words.slice(named) : tokens.filter((t) => !t.startsWith("-"));
    return { path, rest, flags: { ...loose, ...read.input }, help, missing: read.missing.map((flag) => flag.name),
      repeated: [...new Set([...read.repeated.map((flag) => flag.name), ...twice, ...Object.keys(loose).filter((name) => Object.hasOwn(read.input, name))])] };
  }

  /** Grants are patterns; "!pattern" takes commands back out ("*", "!agent report"). "~pattern"
   * grants without listing in the prompt's quick reference: found through the per-message hints
   * (the voice prompt has no room for a line per rarely used command). */
  granted(path, grants = ["*"]) {
    return isGranted(path, grants);
  }

  _visible(grants) {
    return [...this.commands.values()].filter((c) => this.granted(c.path, grants));
  }

  help(grants) {
    const lines = ["Namespaces (use \"<namespace> --help\", \"<command> --help\", or \"search <words>\"):"];
    for (const ns of [...this.namespaces.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const count = [...ns.commands].filter((p) => this.granted(p, grants)).length;
      if (count) lines.push(`  ${ns.name.padEnd(10)} ${ns.description} (${count})`);
    }
    return { ok: true, text: lines.join("\n") };
  }

  namespaceHelp(name, grants) {
    const ns = this.namespaces.get(name);
    const commands = ns ? [...ns.commands].filter((p) => this.granted(p, grants)).map((p) => this.commands.get(p)) : [];
    if (!commands.length) return this._unknown(name, grants);
    const lines = [`${ns.name}: ${ns.description}`, ...commands.map((c) => `  ${c.name.padEnd(18)} ${c.description}`)];
    if (ns.docs) lines.push(`Docs: os docs show ${ns.docs}`);
    return { ok: true, text: lines.join("\n") };
  }

  describe(path) {
    const c = this.commands.get(path);
    const shape = c.args?.shape || c.args?._def?.schema?.shape || {};
    const positional = new Set(c.positional || []);
    const lines = [`${this.usage(path)} -- ${c.description}`];
    const fields = Object.entries(shape);
    if (fields.length) {
      lines.push("Args:");
      for (const [key, schema] of fields) {
        const desc = schema.description || unwrap(schema)?.description || "";
        lines.push(`  ${key}${isOptional(schema) ? "?" : ""}: ${typeName(schema)}${positional.has(key) ? " (positional)" : ""}${desc ? ` -- ${desc}` : ""}`);
      }
    }
    if (c.risk) lines.push(`Risk: ${c.risk}`);
    for (const ex of c.examples || []) lines.push(`Example: os({ cmd: ${JSON.stringify(ex.cmd || path)}${ex.args ? `, args: ${JSON.stringify(ex.args)}` : ""} })`);
    if (c.docs) lines.push(`Docs: os docs show ${c.docs}`);
    return { ok: true, text: lines.join("\n") };
  }

  schemaOf(path) {
    const c = this.commands.get(path);
    return c?.args ? zodToJsonSchema(c.args, { $refStrategy: "none" }) : { type: "object", properties: {} };
  }

  _indexed(grants) {
    if (!this._index) {
      this._index = new Map([...this.commands.values()].map((c) => [c.path, commandIndex(c, this.namespaces.get(c.namespace))]));
    }
    return this._visible(grants).map((command) => ({ command, index: this._index.get(command.path) }));
  }

  /** Commands matching words, deterministically ranked (CommandMatcher). */
  match(query, grants, options = {}) {
    return rank(query, this._indexed(grants), options);
  }

  search(query, grants, limit = 12) {
    const found = this.match(query, grants, { limit, min: 1 });
    if (!found.length) return { ok: true, text: `No command matches "${query}". Try "help".` };
    return { ok: true, text: found.map(({ command }) => `${this.usage(command.path)} -- ${command.description}`).join("\n") };
  }

  /** "calendar search <query> [limit]" from the schema. */
  usage(path, { named: withNamed = true } = {}) {
    const c = this.commands.get(path);
    const shape = c.args?.shape || c.args?._def?.schema?.shape || {};
    // Required inputs that are not positional are part of the call too: "create new <kind> <id>"
    // read as complete, and "create new app subscriptions" was refused for name and request
    // (2026-12-08 test laptop scene 8). They show as the args they go in: "create new <kind> <id> {name, request}".
    const positional = c.positional || [];
    // Plain values only: an object or list input (a target, a plan) needs its --help anyway.
    const plain = (k) => ["ZodString", "ZodNumber", "ZodBoolean", "ZodEnum"].includes(unwrap(shape[k])?._def?.typeName);
    const named = !withNamed ? [] : Object.keys(shape).filter((k) => !positional.includes(k) && shape[k] && !isOptional(shape[k]) && !hasDefault(shape[k]) && plain(k));
    // A positional choice shows its values: "create new <kind>" read as free text, and the model sent
    // "create new project ..." (2026-12-09 showcase s08). Short lists only; longer ones are in --help.
    const choices = (k) => { const s = unwrap(shape[k]); const v = s?._def?.typeName === "ZodEnum" ? s._def.values : null; return v && v.length <= 5 ? v.join("|") : null; };
    const slot = (k) => { const c = choices(k); return isOptional(shape[k]) ? `[${c || k}]` : `<${c || k}>`; };
    return [path, ...positional.map(slot), ...(named.length ? [`{${named.join(", ")}}`] : [])].join(" ");
  }

  /** One example call, as the model would write it. */
  exampleCall(path) {
    const ex = this.commands.get(path)?.examples?.[0];
    if (!ex) return null;
    return `os(${JSON.stringify({ cmd: ex.cmd || path, ...(ex.args ? { args: ex.args } : {}) })})`;
  }

  /**
   * The quick reference in an agent's system prompt, generated from the packs for its grants:
   * every namespace it can use with its commands, in pack order. Deterministic, so the prompt
   * (and the provider's cache) only changes when the installed commands do.
   */
  quickReference(grants, { named = true } = {}) {
    grants = grants.filter((pattern) => !pattern.startsWith("~"));
    const lines = [];
    const nameOnly = [];
    for (const ns of this.namespaces.values()) {
      const all = [...ns.commands].filter((p) => this.granted(p, grants)).map((p) => this.commands.get(p));
      if (!all.length) continue;
      // A large namespace (reference: "summary") lists only its everyday commands (quick: true) and
      // how many more there are ("<namespace> --help" lists them), so the prompt stays in its budget.
      const commands = ns.reference === "summary" ? all.filter((c) => c.quick) : all;
      // One with no everyday command is only named, on one closing line (every namespace costs a word).
      if (!commands.length) { nameOnly.push(ns.name); continue; }
      // Grouped commands ("submission list", "submission status <id>") show once, as
      // "submission list|status": their arguments are one --help away, and the line stays short.
      const groups = new Map();
      const parts = [];
      for (const c of commands) {
        const words = c.path.slice(ns.name.length + 1).split(" ");
        if (words.length < 2) { parts.push({ text: this.usage(c.path, { named }).slice(ns.name.length + 1) }); continue; }
        if (!groups.has(words[0])) { groups.set(words[0], []); parts.push({ group: words[0] }); }
        groups.get(words[0]).push(words.slice(1).join(" "));
      }
      const more = all.length - commands.length;
      let names = parts.map(p => p.group ? `${p.group} ${groups.get(p.group).join("|")}` : p.text).join(" | ");
      // Keep the text prompt compact when it also spells out required inputs.
      if (more) names += named ? ` +${more}` : ` | +${more} more`;
      // No "(docs <topic>)" per line: the prompt's guides section names every topic and what it
      // covers, and "<namespace> --help" names its guide. The pointer repeated those on every line
      // (about 480 chars of the text reference, 2026-12-16).
      lines.push(`${ns.name}: ${names}`);
    }
    if (nameOnly.length) lines.push(`also (<namespace> --help): ${nameOnly.join(", ")}`);
    return lines.join("\n");
  }

  /**
   * What the catalogue tells, and whether it is all our own words (`own`): not the person's things a search
   * found, nor the lines of an installed app.
   */
  _told(result) {
    const text = JSON.stringify(result);
    const theirs = /"(?:Your things|Available):/u.test(text) || (this.catalogue?.apps || []).some((app) => app.external && text.includes(app.id));
    return { result, ...(theirs ? {} : { own: true }) };
  }

  /** Commands for one message: top matches with usage and an example, minus ones already
   * shown in the conversation. Returns [{ id, text }]; id is "cmd:<path>". */
  suggest(message, grants, { limit = 4, min = 3, exclude = new Set() } = {}) {
    return this.match(message, grants, { limit: limit + exclude.size, min })
      .filter(({ command }) => !exclude.has(`cmd:${command.path}`)).slice(0, limit)
      .map(({ command }) => {
        const example = this.exampleCall(command.path);
        return { id: `cmd:${command.path}`, text: `${this.usage(command.path)} -- ${command.description}${example ? `\n  e.g. ${example}` : ""}` };
      });
  }

  /**
   * Find <words> [--kind <kind>] -- the person's own things by name (the launcher's
   * search: VMs, tasks, documents, videos, experiences, contacts, files) with their ids, then the
   * best catalogue entries and guide sections, one line each. `ownSearch` is set by the service.
   */
  async findText(query, { kind = null, threadId = null } = {}) {
    const words = String(query || "").replace(/\s*--kind\s+(\S+)/u, (_, k) => { kind = k; return ""; }).trim();
    const own = this.ownSearch && words ? await this.ownSearch(words, { kind, limit: 5, threadId }).catch(() => ({ items: [], skipped: ["your things"] })) : null;
    const left = own?.leftOut ? { leftOut: own.leftOut, note: own.note } : {};
    const lines = (items) => items.map((t) => `- ${thingLine(t)}${t.note ? ` (${t.note})` : ""}`);
    const mine = lines((own?.items || []).filter(t => t.owned !== false));
    const available = lines((own?.items || []).filter(t => t.owned === false));
    const matches = [...(mine.length ? ["Your things:", ...mine] : []), ...(available.length ? ["Available:", ...available] : [])];
    const found = kind ? { entries: [], guides: [] } : this.catalogue.find(words, { limit: 8, guides: 3 });
    const can = [...found.entries, ...found.guides].map((e) => this.catalogue.line(e));
    // A source that failed or was too slow: what it holds is unknown, so nothing is said about it.
    const missed = own?.skipped?.length ? { notSearched: own.skipped } : {};
    if (!matches.length && own?.skipped?.length && (kind || !can.length)) return { ok: true, ...missed, ...left,
      text: `Nothing found for "${words}" so far, but these didn't answer: ${own.skipped.join(", ")}. It may still be there: run find again before you say that it doesn't exist.` };
    if (!matches.length && !can.length) return { ok: true, text: `Nothing matches "${words}". Try other words, or caps <app> for everything an app can do.`, ...left };
    // What acts on each kind of thing found, once per kind, with its inputs.
    const kinds = new Map();
    for (const t of own?.items || []) if (t.actions?.length && !kinds.has(t.kind)) kinds.set(t.kind, t.actions);
    const acts = [...kinds].flatMap(([k, ids]) => {
      const lines = ids.map((id) => this.catalogue.get(id)).filter(Boolean).map((e) => `  ${this.catalogue.line(e)}`);
      return lines.length ? [`For a ${k}:`, ...lines] : [];
    });
    const text = [...(matches.length ? [...matches, ...acts, ...(can.length ? ["Also:"] : [])] : []), ...can].join("\n");
    return { ok: true, text, ...missed, ...left,
      howTo: `${matches.length ? "Act on a thing with its id in its app's commands (caps <app>). " : ""}Run one: os({"cmd":"do <id>","args":{...}}). Inputs in full: caps <id>.` };
  }

  /**
   * Do <entry id> -- run a catalogue entry. A command runs as itself; an RPC method or an
   * app command becomes the one operation the tool loop approves and runs, and a change is then
   * read back (readBack: the entry's check) unless it confirms itself.
   */
  /**
   * The entry a "do" names, as models actually write it: an id with its inputs glued on
   * (`rpc:MailRpc.getMessages{"limit":5}`, JS-style keys too), an app command without its
   * `app:<appId>:` prefix (`browser.page.read`) or without `app:` (`org.appmage.Browser:x`).
   * Returns { id, inputs } (inputs null when none were written), or null.
   */
  entryRef(raw) {
    const text = String(raw || "").trim().replace(/^do\s+/u, "");
    const match = /^([A-Za-z][\w.-]*(?::[\w.-]+)*)\s*(.*)$/su.exec(text);
    if (!match) return null;
    const [, word, tail] = match;
    let inputs = null;
    if (tail.startsWith("{")) {
      inputs = parseLooseObject(tail);
      if (!inputs) return null;
    } else if (/^(?:"[^"]*"|'[^']*'|[^\s{}]+)$/u.test(tail)) {
      // One plain value after the id ("do app:x:mode.set true", "... 40", "... dark"): its value.
      const bare = tail.replace(/^(["'])(.*)\1$/su, "$2");
      inputs = { value: bare === "true" ? true : bare === "false" ? false : bare !== "" && Number.isFinite(Number(bare)) ? Number(bare) : bare };
    } else if (tail) return null;
    const candidates = [word, `app:${word}`];
    for (const id of candidates) if (this.catalogue.get(id)) return { id, inputs };
    // An app command under the wrong source ("rpc:browser.navigate", 2026-12-07 test laptop g.web.site1:
    // the model then launched the Browser and fetched the page instead) is that app command.
    const bare = word.replace(/^(rpc|cmd|ui|guide|setting):(?=[a-z][\w-]*\.[\w.-]+$)/u, "");
    if (!/^(rpc|cmd|app|ui|guide|setting):/u.test(bare)) {
      const tails = this.catalogue.ids().filter((id) => id.startsWith("app:") && id.endsWith(`:${bare}`));
      if (tails.length === 1) return { id: tails[0], inputs };
    }
    // A command named as "<group>:<verb>" or "<group>.<verb>" is that os command (2026-12-11 default s07: "do
    // contacts:message" was refused, a red failure on camera, and the same send ran as "contacts message" next).
    const pair = /^([a-z][\w-]*)[:.]([a-z][\w-]*)$/u.exec(word);
    if (pair && !/^(rpc|cmd|app|ui|guide|setting)$/u.test(pair[1]) && this.catalogue.get(`cmd:${pair[1]} ${pair[2]}`)) return { id: `cmd:${pair[1]} ${pair[2]}`, inputs };
    // Ids models make up for a setting or a method, one call lost each time (2026-12-07
    // run 160108: "rpc:SettingRpc.accessibility.magnifierMode", "rpc:SettingRpc.set.appearance.uiFontSize",
    // "rpc:SettingsRpc.setSetting" were refused, the right one ran on the next model call).
    // A setting's group.key at the end of the id is that setting; a method of a class that does
    // not exist, found in exactly one class, is that method.
    const settings = this.catalogue.ids().filter((id) => id.startsWith("setting:") && new RegExp(`[.:]${id.slice(8).replace(/[.]/gu, "\\.")}$`, "u").test(word));
    if (settings.length === 1) return { id: settings[0], inputs };
    const method = /^rpc:([A-Za-z]\w*)\.([A-Za-z]\w*)$/u.exec(word);
    if (method && !this.catalogue.ids().some((id) => id.startsWith(`rpc:${method[1]}.`))) {
      const same = this.catalogue.ids().filter((id) => id.startsWith("rpc:") && id.endsWith(`.${method[2]}`));
      if (same.length === 1) return { id: same[0], inputs };
    }
    return null;
  }

  async doEntry(id, args = {}, ctx = {}) {
    await this.catalogue.load();
    const ref = this.entryRef(id);
    const text = ref?.id || String(id || "").trim();
    const entry = this.catalogue.get(text);
    // `id` is an input like any other (a VM's id, an event's id); only "do" with no entry named
    // uses args.id as the entry, and that caller takes it out (every id was dropped).
    let input = { ...(args && typeof args === "object" ? args : {}), ...(ref?.inputs || {}) };
    if (!entry) {
      const near = this.catalogue.find(text.replace(/^(rpc|cmd|app|ui|guide):/u, ""), { limit: 4, guides: 0 }).entries.map((e) => e.id);
      return { own: true, result: { ok: false, code: "UNKNOWN_ENTRY", error: `No catalogue entry "${text}".`, ...(near.length ? { didYouMean: near } : {}), hint: "Use find <words> or caps <app>." } };
    }
    if (entry.agent === false) return { own: true, result: { ok: false, code: "NOT_FOR_AGENTS", error: `${entry.id} is not available to agents.` } };
    // The read that shows the change (its check), called with the inputs it shares with the
    // change (checkInput), e.g. getEvent with the eventId that was just edited.
    const readBackFor = (params = {}) => {
      if (entry.verifies || !entry.check) return {};
      const keys = entry.checkInput || [];
      return { readBack: { method: entry.check, params: Object.fromEntries(keys.filter((k) => params[k] !== undefined).map((k) => [k, params[k]])) } };
    };
    if (entry.kind === "guide") return this._told(this.catalogue.detail(entry));
    if (entry.source === "command") {
      const out = await this.resolve({ cmd: entry.id.slice(4), args: input }, ctx);
      const sent = out.ops?.length === 1 && out.ops[0].tool === "os_rpc_call" ? out.ops[0].args?.params || {} : input;
      return out.ops ? { ...out, ...readBackFor(sent) } : out;
    }
    if (entry.source === "rpc") {
      const params = this.catalogue.withAppIds(entry, input);
      return { ops: [{ tool: "os_rpc_call", args: { method: entry.id.slice(4), params } }], command: `do ${entry.id}`, args: params, ...readBackFor(params) };
    }
    if (entry.source === "setting") {
      // setting:<group>.<key> -> one checked change through OSConfigurationRpc.setSetting.
      const [group, ...rest] = entry.id.slice("setting:".length).split(".");
      const value = input.value ?? Object.values(input)[0];
      // No value: a question about the setting ("how see-through are my windows set?") reads it.
      if (value === undefined) {
        const params = { group, key: rest.join(".") };
        return { ops: [{ tool: "os_rpc_call", args: { method: "OSConfigurationRpc.getSetting", params } }], command: `do ${entry.id}`, args: params };
      }
      const params = { group, key: rest.join("."), value };
      return { ops: [{ tool: "os_rpc_call", args: { method: "OSConfigurationRpc.setSetting", params } }], command: `do ${entry.id}`, args: params };
    }
    if (entry.source === "app-state") {
      if (!ctx.appTarget) return { own: true, result: { ok: false, code: "NO_LIVE_UI", error: "An app's state needs the desktop session." } };
      const [, appId, state] = entry.id.match(/^app:([^:]+):(.+)$/u) || [];
      let prepared;
      try { prepared = await ctx.appTarget(appId, "app.state.read", null, { state }); } catch (error) {
        return { result: { ok: false, code: error.code || "APP_NOT_READY", error: error.message } };
      }
      return { ops: [{ tool: "os_semantic_ui", args: { target: prepared.target, kind: "command", id: "app.state.read", value: { id: state, input } } }], command: `do ${entry.id}`, args: input };
    }
    if (entry.source === "app-command" && entry.windowless) {
      // An installed app's backend command runs without opening the app, through
      // its sandboxed backend; the approval uses the command's effective risk (AgentToolLoop).
      const [, appId, commandId] = entry.id.match(/^app:([^:]+):(.+)$/u) || [];
      const params = { appId, command: commandId, input: input || {} };
      return { ops: [{ tool: "os_rpc_call", args: { method: "AppBackendRpc.runCommand", params } }], command: `do ${entry.id}`, args: input };
    }
    if (entry.source === "app-command") {
      if (!ctx.appTarget) return { own: true, result: { ok: false, code: "NO_LIVE_UI", error: "App commands need the desktop session." } };
      const [, appId, commandId] = entry.id.match(/^app:([^:]+):(.+)$/u) || [];
      let prepared;
      try {
        prepared = await ctx.appTarget(appId, commandId, entry.surface || null, { background: entry.background === true });
      } catch (error) {
        return { result: { ok: false, code: error.code || "APP_NOT_READY", error: error.message } };
      }
      const objectInput = !entry.input || entry.input.type === "object";
      // The app is the target already: an "app" field the command does not take is dropped
      // (browser.navigate { app, url } failed "unknown field app", run 170113 g.web.site7).
      const props = entry.input?.properties || null;
      // A whole os call nested as the input ({cmd: "do app:...", args: {ref: 3}}): its args are
      // the input (a test laptop's live turn 4: follow-link refused "unknown fields cmd, args").
      if (objectInput && props && typeof input.cmd === "string" && input.args && typeof input.args === "object" && !("cmd" in props) && !("args" in props)) input = { ...input.args };
      if (objectInput && props) for (const key of ["app", "appId"]) if (input[key] !== undefined && !(key in props)) { const { [key]: _drop, ...rest } = input; input = rest; }
      // One of a list given on its own: files.quicklook.open {path} when it takes {paths: [...]}
      // failed "unknown field path", and the voice cap ended the turn (2026-12-08 run 041554,
      // g.today.chain.folder-peek). A field the command does not take whose plural is a list is that list.
      if (objectInput && props) {
        for (const key of Object.keys(input)) {
          const plural = `${key}s`;
          if (!(key in props) && props[plural]?.type === "array" && input[plural] === undefined) {
            const { [key]: one, ...rest } = input;
            input = { ...rest, [plural]: Array.isArray(one) ? one : [one] };
          }
        }
        // One value under a name the command does not take, and one list it takes left empty:
        // files.quicklook.open {entry: path} (rerun of g.today.chain.folder-peek).
        const unknown = Object.keys(input).filter((key) => !(key in props));
        const lists = Object.keys(props).filter((key) => props[key]?.type === "array" && input[key] === undefined);
        if (unknown.length === 1 && lists.length === 1 && typeof input[unknown[0]] === "string") {
          const { [unknown[0]]: one, ...rest } = input;
          input = { ...rest, [lists[0]]: [one] };
        }
      }
      // A number or yes/no said for a text input is that text, at any depth (a form's quantity 2
      // for browser.page.fill's value), as the packs' own coerce does.
      if (objectInput && entry.input) input = matchSchemaScalars(entry.input, input);
      const value = objectInput ? input : (input.value ?? input.input ?? Object.values(input)[0]);
      // A command that takes one plain value (true/false, a number, a word) was called with none:
      // it reached the app as {} and failed there, and the model retried the same call.
      if (!objectInput && value === undefined) {
        const kind = entry.input.type === "boolean" ? "true or false" : entry.input.enum ? entry.input.enum.join(", ") : `a ${entry.input.type || "value"}`;
        return { own: true, result: { ok: false, code: "VALUE_REQUIRED", error: `${entry.id} needs a value (${kind}) in args.value, e.g. {"value": ${entry.input.type === "boolean" ? "true" : JSON.stringify(entry.input.enum?.[0] ?? "...")}}. Nothing was changed.` } };
      }
      const op = { tool: "os_semantic_ui", args: { target: prepared.target, kind: "command", id: commandId, ...(objectInput && !Object.keys(input).length ? {} : { value }) } };
      return { ops: [op], command: `do ${entry.id}`, args: input, ...(typeof prepared.shown === "boolean" ? { shown: prepared.shown, app: appId } : {}),
        ...(prepared.launched ? { note: prepared.background ? `Started ${appId} in the background; its window stays closed.` : `Opened ${appId} first.` } : {}) };
    }
    return { own: true, result: { ok: false, code: "NOT_RUNNABLE", error: `${entry.id} is a UI control: use it only when the user wants to watch, through ui act.` } };
  }

  async _grantedAlternatives(command, grants) {
    if (!this.catalogue || !this.granted("do", grants)) return [];
    await this.catalogue.load();
    // The intents say what the command is for in people's words ("delete the file"): with them
    // "files delete" finds the file trash/delete entries, not any entry that deletes something.
    const words = `${command.path} ${command.description || ""} ${(command.intents || []).join(" ")}`;
    // Commands are left out before the best are taken: with enough of them ("files move", "files
    // write") they filled the list, and "files delete" had no file entry left to offer.
    const found = this.catalogue.rank(words).map((s) => s.entry)
      .filter((e) => e.kind !== "guide" && !e.id.startsWith("cmd:")).slice(0, 6).map((e) => e.id);
    // The RPC the command itself would call comes first (2026-12-06 test laptop: refused "workflow
    // list" offered ProjectsRpc.workflowList and listWindowPlaces, not WorkflowRpc.list).
    const backing = this._backing(command);
    // A command that runs one of the Assistant's own tools (secrets fill puts a password in the
    // page unseen) has no catalogue entry that does the same job: what shares its words does
    // something else. 2026-12-07 test laptop g.acct.typed: on a call, refused "secrets fill" offered
    // ClipboardRpc.read and browser.page.type; the turn typed the username and told the person
    // to enter the password themselves instead of handing the sign-in over.
    if (backing?.tool) return [];
    const own = backing?.rpc || null;
    const ownId = own && this.catalogue.get(`rpc:${own}`) ? `rpc:${own}` : null;
    // Then those of the command's own area, and others only when it has none: "files delete" offered forgetting the clipboard.
    const area = String(command.path).split(" ")[0];
    const near = found.filter((id) => ofArea(id, area));
    // What can be undone comes before what cannot: "delete" entries with a "trash" twin name the twin first.
    const undoable = (id) => {
      const twin = id.replace(/delete/u, "trash"), entry = twin === id ? null : this.catalogue.get(twin);
      return entry && !entry.hidden ? [twin, id] : [id];
    };
    return [...new Set([...(ownId ? [ownId] : []), ...(near.length ? near : found)].flatMap(undoable))].slice(0, 3);
  }

  /**
   * Hints this agent can act on: a command it may not run becomes the RPC the command would call
   * (its "do rpc:..." is granted), or is dropped (2026-12-06 test laptop: voice was shown cmd:thread
   * send and cmd:workflow run, then refused them).
   */
  runnableHints(found = [], grants = ["*"]) {
    if (!this.catalogue) return found;
    const out = [];
    for (const hit of found) {
      const path = String(hit?.id || "").startsWith("cmd:") ? hit.id.slice(4) : null;
      if (!path || this.granted(path, grants)) { out.push(hit); continue; }
      const rpc = this.granted("do", grants) ? this._backingRpc(this.commands.get(path)) : null;
      const entry = rpc ? this.catalogue.get(`rpc:${rpc}`) : null;
      if (entry && !out.some((h) => h.id === entry.id)) out.push({ ...hit, id: entry.id, text: this.catalogue.line(entry, hit.best ? { full: true } : {}) });
    }
    return out;
  }

  /** The RPC a pack command maps to, found by building (never running) its call from its first
   * example or no arguments; null when it is not one RPC. */
  _backingRpc(command) {
    return this._backing(command)?.rpc || null;
  }

  /** What a command runs: { rpc } or { tool }, from its own builder with example inputs; null when unknown. */
  _backing(command) {
    // An async builder reads live state first (the recorder's stop/pause/resume): never probed.
    if (typeof command?.to !== "function" || command.to.constructor?.name === "AsyncFunction") return null;
    for (const args of [...(command.examples || []).map((e) => e?.args || {}), {}]) {
      try {
        const call = command.to(args);
        if (typeof call?.then === "function") { call.then(null, () => {}); return null; }
        if (call && typeof call.rpc === "string") return { rpc: call.rpc };
        if (call && typeof call.tool === "string") return { tool: call.tool };
      } catch { /* try the next */ }
    }
    return null;
  }

  _unknown(text, grants) {
    const words = String(text || "").split(/\s+/u).filter(Boolean);
    // "projects list" is no command, but the catalogue has the entries it means: offer those
    // first (2026-12-07 test laptop g.proj.doc3/doc5: "files list" was offered, and ~/Projects listed).
    // An invented area word ("mail search", "email list") names its owner: entries of that RPC
    // class, app or command group come first. "Summarize the email from Dr. Zelmont" tried
    // "mail search", was offered contacts and web search, and was answered from chat and memory
    // searches instead of the mail it asked about (2026-12-09 default VM).
    const area = String(words[0] || "").toLowerCase();
    const ownedBy = (id) => ofArea(id, area);
    const found = this.catalogue?._docs ? this.catalogue.find(text, { limit: 12, guides: 0 }).entries.map((e) => e.id) : [];
    // Of the area's own entries, its methods before what works through its window.
    const own = found.filter(ownedBy);
    const entries = [...own.filter((id) => !id.startsWith("app:")), ...own.filter((id) => id.startsWith("app:")), ...found.filter((id) => !ownedBy(id)).slice(0, 3)].slice(0, 5).map((id) => `do ${id}`);
    // A command named after the tool it runs ("shell read output" for shell_read_output, 2026-12-11
    // default VM): that command, first. A known group with a wrong verb: the group's commands, with
    // what each does, so the retry picks one instead of searching again.
    const toolName = words.map((w) => w.toLowerCase().replace(/-/gu, "_")).join("_");
    const byTool = this._visible(grants).filter((c) => this._backing(c)?.tool === toolName).map((c) => c.path);
    const group = this.namespaces.has(area) ? [...this.namespaces.get(area).commands].filter((p) => this.granted(p, grants)) : [];
    const near = [...new Set([...byTool, ...entries, ...this._visible(grants).filter((c) => words.some((w) => c.path.includes(w))).map((c) => c.path)])].slice(0, 8);
    return { ok: false, code: "UNKNOWN_COMMAND", error: `Unknown command "${text}".`, ...(near.length ? { didYouMean: near } : {}),
      ...(group.length ? { [`${area}Commands`]: group.slice(0, 30).map((p) => `${p} -- ${this.commands.get(p).description}`) } : {}),
      hint: group.length ? `"${area}" has only the commands listed; "<command> --help" gives one's inputs.` : "Use \"help\" or \"search <words>\"." };
  }

  /**
   * Resolves one os call. Returns `{ result }` for help, discovery, refs and errors (nothing to
   * approve), `{ op: { tool, args }, command }` for an operation the tool loop must decide and
   * run, or `{ run, command, args }` for a native handler.
   */
  async resolve({ cmd, args = {}, view } = {}, ctx = {}) {
    // The whole call nested under args ({args: {cmd: "do rpc:X.y", args: {...}}}) came back as the
    // namespace list (2026-12-08 full run, g.how.focus): it is that call.
    if (!String(cmd || "").trim() && typeof args?.cmd === "string" && args.cmd.trim()) {
      ({ cmd, args = {} } = { cmd: args.cmd, args: args.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args : {} });
    }
    const grants = ctx.grants || ["*"];
    const text = String(cmd || "").trim();
    if (!text || text === "help" || text === "--help") return { own: true, result: this.help(grants) };
    const parsed = this.parse(text);
    if (!parsed.path) {
      const [first, second, ...more] = tokenize(text);
      // The catalogue: find, caps, do (search is find).
      if (this.catalogue && ["find", "search", "caps", "do"].includes(first)) {
        if (!this.granted(first === "search" ? "find" : first, grants)) {
          return { own: true, result: { ok: false, code: "NOT_GRANTED", error: `"${first}" is not available to this agent.`, ...(ctx.notGrantedHint ? { hint: ctx.notGrantedHint } : {}) } };
        }
        const rest = [second, ...more].filter((w) => w !== undefined).join(" ").trim();
        if (first === "do") {
          if (rest) return this.doEntry(rest, args, ctx);
          // The entry as the model nested it: {cmd: "do", args: {cmd: "rpc:X.y", args: {...}}}
          // came back 'No catalogue entry ""' five times in one turn (2026-12-08 run 041554,
          // g.heard.open6). An id under cmd or entry, and inputs under args, are that call.
          const { id, cmd: inner, entry, args: nested, ...entryArgs } = args || {};
          const entryId = [id, inner, entry].find((v) => typeof v === "string" && v.trim());
          const named = typeof entryId === "string" ? entryId.trim().replace(/^do\s+/u, "") : entryId;
          const inputs = nested && typeof nested === "object" && !Array.isArray(nested) ? { ...entryArgs, ...nested } : entryArgs;
          return this.doEntry(named, inputs, ctx);
        }
        await this.catalogue.load();
        if (first === "caps") return this._told(this.catalogue.caps(rest || args.group || args.id));
        // The words under whatever name the model gave them ("find" with {words} or {text} came back
        // "Nothing matches """ eleven times in one turn, 2026-12-06). None at all: say what to give.
        const words = rest || [args.query, args.words, args.text, args.q, args.name, args.what].find((v) => typeof v === "string" && v.trim()) || "";
        if (!words.trim()) return { own: true, result: { ok: false, code: "INVALID_ARGS", error: "find needs words: os({\"cmd\":\"find pin text editor launcher\"})." } };
        return this._told(await this.findText(words, { kind: args.kind || null, threadId: ctx.threadId || null }));
      }
      if (first === "search") return { own: true, result: this.search([second, ...more].join(" ") || args.query, grants) };
      // A catalogue id written without "do" (rpc:X.y, setting:a.b, browser.page.read):
      // the same request, so it runs as "do <id>" -- under the same grant.
      if (this.catalogue && this.granted("do", grants)) {
        await this.catalogue.load();
        if (this.entryRef(text)) return this.doEntry(text, args, ctx);
        // An id that is not in the catalogue ("rpc:ProjectsRpc.projectList", 2026-12-07) gets the
        // entries close to it, as "do" does, not "Use help".
        if (/^(rpc|app|setting|cmd):\S/u.test(text)) return this.doEntry(text.split(/\s/u)[0], args, ctx);
      }
      if (first === "read" && second) return { own: true, result: this.readRef(second, view, ctx) }; // counted when it was read first
      if (this.namespaces.has(first)) {
        const sub = second && second !== "help" && !second.startsWith("-") ? `${first} ${second}` : null;
        if (sub && [...this.namespaces.get(first).commands].some((p) => p.startsWith(`${sub} `) && this.granted(p, grants))) {
          const group = [...this.namespaces.get(first).commands].filter((p) => p.startsWith(`${sub} `) && this.granted(p, grants)).map((p) => `  ${p}  -- ${this.commands.get(p).description}`);
          return { own: true, result: { ok: true, text: group.join("\n") } };
        }
        if (!sub || parsed.help) return { own: true, result: this.namespaceHelp(first, grants) };
      }
      // A guessed command ("files rename a b") is often a catalogue entry by another
      // name; offer those, as for a command this agent may not run.
      const unknown = this._unknown(text, grants);
      const instead = await this._grantedAlternatives({ path: text.split(/\s+/u).filter((w) => !/[/~.]/u.test(w)).slice(0, 4).join(" "), description: "" }, grants);
      return { own: true, result: instead.length ? { ...unknown, instead: instead.map((id) => `do ${id}`) } : unknown };
    }
    const command = this.commands.get(parsed.path);
    if (!this.granted(command.path, grants)) {
      // Often a catalogue entry this agent may run does the same job (voice can't
      // "files edit" but can do rpc:FileManagerRpc.renameOrMove, which asks when it should).
      const instead = await this._grantedAlternatives(command, grants);
      return { own: true, result: { ok: false, code: "NOT_GRANTED", error: `"${command.path}" is not available to this agent.`,
        ...(instead.length ? { instead: instead.map((id) => `do ${id}`), insteadHint: "One of these runs here now (it asks the person when it must); use it rather than handing the task over." } : {}),
        ...(ctx.notGrantedHint ? { hint: ctx.notGrantedHint } : {}),
        // How the command's own hand-off is said, in its words (g.acct.type-it).
        ...(ctx.notGrantedHint && !instead.length && typeof command.handOff === "string" ? { sayWhenHandedOver: `Say what happens in these words: ${command.handOff}.` } : {}) } };
    }
    if (parsed.help) return { own: true, result: this.describe(command.path) };

    const fromWords = {};
    const places = positionalsFor(command, command.positional || [], parsed.rest.length, (name) => parsed.flags[name] !== undefined || args?.[name] !== undefined);
    places.forEach((key, index) => {
      if (index < parsed.rest.length) fromWords[key] = index === places.length - 1 ? parsed.rest.slice(index).join(" ") : parsed.rest[index];
    });
    const said = args && typeof args === "object" ? args : {};
    const repeated = [...new Set([...parsed.repeated, ...Object.keys(parsed.flags).filter((name) => Object.hasOwn(fromWords, name))])];
    const empty = parsed.missing.filter((name) => said[name] === undefined);
    if (empty.length || repeated.length) {
      return { own: true, result: { ok: false, code: "INVALID_ARGS", error: `Invalid arguments for "${command.path}".`,
        problems: [...empty.map((name) => `${name}: its flag needs a value`), ...repeated.map((name) => `${name}: given twice; give it once`)], help: this.describe(command.path).text } };
    }
    const typed = fromJson(command.json, { ...fromWords, ...parsed.flags });
    const merged = applyWords(command.words, coerce(command.args?.shape || command.args?._def?.schema?.shape, applyAliases(command.aliases, { ...typed, ...said })));
    let valid = merged;
    if (command.args) {
      const checked = command.args.safeParse(merged);
      if (!checked.success) {
        // A value given under a name the command does not take is dropped by the check: say which,
        // so the retry puts it under the right name (2026-12-10 s05: the lunch's time was given
        // under another name, dropped, and "start: Required" alone did not say where it went).
        const shape = command.args?.shape || command.args?._def?.schema?.shape || null;
        const unknown = shape ? Object.keys(merged).filter((k) => !(k in shape)) : [];
        return { own: true, result: {
          ok: false, code: "INVALID_ARGS", error: `Invalid arguments for "${command.path}".`,
          problems: [...checked.error.issues.map((i) => `${i.path.join(".") || "(args)"}: ${i.message}`),
            ...(unknown.length ? [`${unknown.join(", ")}: not taken by this command (use the names in Args)`] : [])],
          help: this.describe(command.path).text,
        } };
      }
      // A value under a name the command does not take is dropped even when the rest is valid: "calendar update" given
      // startAtUtc/endAtUtc (the event's own field names) became an empty change and the move was blocked (b2 on the
      // default VM 2026-12-10, both takes). Refused the same way, so the retry uses the command's names.
      const shape = command.args?.shape || command.args?._def?.schema?.shape || null;
      const dropped = shape ? Object.keys(merged).filter((k) => !(k in shape) && merged[k] !== undefined) : [];
      if (dropped.length) {
        return { own: true, result: {
          ok: false, code: "INVALID_ARGS", error: `Invalid arguments for "${command.path}".`,
          problems: [`${dropped.join(", ")}: not taken by this command (use the names in Args)`],
          help: this.describe(command.path).text,
        } };
      }
      valid = checked.data;
    }
    if (command.run) return { run: command.run, command: command.path, args: valid };
    // "ui act" naming only the app, for one of its commands, finds the app's live window
    // as "do app:<app>:<id>" does. Sent to the app as it was, it was refused ("Resolve an exact live
    // surface ... windowInstanceId") and the sign-in was left half done (2026-12-08 test laptop run
    // 142647, g.acct.typed-text). An id the app does not have gets the ones close to it.
    if (command.path === "ui act" && valid.kind === "command" && this.catalogue && ctx.appTarget) {
      const target = valid.target && typeof valid.target === "object" ? valid.target : {};
      const app = [target.app, target.appId].find((v) => typeof v === "string" && v.trim());
      if (app && Object.keys(target).every((k) => k === "app" || k === "appId")) {
        await this.catalogue.load();
        // Command ids have no colon: "app:<app>:<id>" or "<app>:<id>" is that id (2026-12-08 rerun
        // 190454, g.acct.clipboard sent "org.appmage.Browser:browser.navigate").
        const id = String(valid.id).split(":").pop();
        const value = valid.value;
        const input = value && typeof value === "object" && !Array.isArray(value) ? value : value === undefined ? {} : { value };
        return this.doEntry(`app:${app.trim()}:${id}`, input, ctx);
      }
    }
    const op = await command.to(valid, ctx);
    if (op?.result) return { result: op.result };
    // A command that ends in one catalogue entry (media play -> the Media app's playback.open)
    // runs it the way "do <entry>" does: the app's live window, opened first when it is not.
    if (typeof op?.entry === "string") {
      const out = await this.doEntry(op.entry, op.input || {}, ctx);
      return out.ops ? { ...out, command: command.path, args: valid, ...(op.readBack ? { readBack: op.readBack } : {}) } : out;
    }
    // A call's declared file paths go with it (cli/index.js): the profile's file rules decide them.
    const asOp = (o) => (o.rpc ? { tool: "os_rpc_call", args: { method: o.rpc, params: o.params || {}, ...(o.paths ? { paths: o.paths } : {}) } } : { tool: o.tool, args: o.args || {} });
    // A batch (several files, several edits) is a list of operations run in order.
    if (Array.isArray(op?.ops) && op.ops.length) return { ops: op.ops.map(asOp), command: command.path, args: valid };
    if (op?.rpc || op?.tool) return { ops: [asOp(op)], command: command.path, args: valid };
    throw new Error(`Command ${command.path} produced no operation.`);
  }

  /** AppBuilder's view options: keep a result small enough for the conversation. */
  shape(value, view = {}, ctx = {}) {
    let out = view.path ? pick(value, view.path) : value;
    if (view.path && out === undefined) return { ok: false, code: "NOT_FOUND", error: `No "${view.path}" in this result.`, keys: keysOf(value) };
    const listKey = out && typeof out === "object" && !Array.isArray(out)
      ? Object.keys(out).find((k) => Array.isArray(out[k])) : null;
    const apply = (list) => {
      let items = list;
      if (view.search) {
        const needle = String(view.search).toLowerCase();
        items = items.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
      }
      const total = items.length;
      const limit = Number(view.limit) > 0 ? Number(view.limit) : DEFAULT_LIST_LIMIT;
      items = items.slice(0, limit);
      if (Array.isArray(view.fields) && view.fields.length) {
        items = items.map((item) => (item && typeof item === "object" ? Object.fromEntries(view.fields.filter((f) => f in item).map((f) => [f, item[f]])) : item));
      }
      return { items, total };
    };
    if (Array.isArray(out)) {
      const { items, total } = apply(out);
      out = total > items.length ? { items, total, shown: items.length } : items;
    } else if (listKey) {
      const { items, total } = apply(out[listKey]);
      out = { ...out, [listKey]: items, ...(total > items.length ? { total, shown: items.length } : {}) };
    } else if (out && typeof out === "object" && Array.isArray(view.fields) && view.fields.length) {
      out = Object.fromEntries(view.fields.filter((f) => f in out).map((f) => [f, out[f]]));
    }
    const text = JSON.stringify(out ?? null);
    if (text.length <= MAX_INLINE_CHARS) return out;
    // Too large: an outline the model can usually answer from (every field, lists as a count and
    // their first items, long text cut), plus a ref to read exact parts. Reading a ref never
    // stores it again.
    const ref = ctx.ref || this._storeRef(value, ctx.threadId);
    let outline = outlineOf(out);
    if (JSON.stringify(outline).length > OUTLINE_CHARS) outline = outlineOf(out, { depth: 1, items: 1, text: 120 });
    return { truncated: true, ref, chars: text.length, outline,
      hint: `Answer from the outline if you can. Otherwise read one part: os({"cmd":"read ${ref}","view":{"path":"<key or key.sub>","limit":10,"fields":["..."],"search":"..."}}).` };
  }

  _storeRef(value, threadId) {
    const ref = `ref-${(++this._refSeq).toString(36)}`;
    this.refs.set(ref, { value, threadId: threadId || null });
    while (this.refs.size > MAX_REFS) this.refs.delete(this.refs.keys().next().value);
    return ref;
  }

  readRef(ref, view = {}, ctx = {}) {
    const entry = this.refs.get(ref);
    if (!entry || (entry.threadId && ctx.threadId && entry.threadId !== ctx.threadId)) return { ok: false, code: "NOT_FOUND", error: `No stored result ${ref}.` };
    const asked = view && Object.keys(view).length;
    // "read ref-8" with no view gave back the same outline, and the Assistant read it
    // four times and gave up. Without a view, read the list itself: each item's main fields.
    if (!asked) {
      const page = compactPage(entry.value);
      if (page) return page;
    }
    return this.shape(entry.value, view || {}, { ...ctx, ref });
  }
}
