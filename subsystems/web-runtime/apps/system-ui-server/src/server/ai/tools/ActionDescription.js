// What an approval card says will happen, in plain words: "Move "Design review with Priya" to
// Thu 10 Dec, 4:00 pm" rather than "Call validated AppMageOS RPC: CalendarRpc.updateEvent
// (parameters withheld from preview)" (2026-12-09 test laptop showcase: every card said only that).
//
// Built from the catalogue entry of the command being run (its description says what it does),
// the thing it changes (an id in its inputs, read by the read that entry or another names for that
// id, e.g. eventId -> CalendarRpc.getEvent) and its inputs. Secret-looking inputs are never shown,
// only that they are there; long text is clipped. Nothing here runs a change.
import { systemTimeZone } from "../../helpers/system-time-zone.js";

const SECRET_KEY = /(pass(word|phrase|code)?|secret|token|api[-_]?key|credential|private[-_]?key|cookie|session[-_]?key|otp|cvv|cvc|card[-_]?number|iban|pin[-_]?code)/iu;
const ID_KEY = /^(id|.+Id|.+Ids)$/u;
const START_KEY = /^(start|startAt|startAtUtc|startDate|startsAt|when|at|due|dueAt|dueDate|scheduledAt)$/iu;
const END_KEY = /^(end|endAt|endAtUtc|endDate|endsAt)$/iu;
const NAME_FIELDS = ["title", "summary", "subject", "displayName", "name", "label", "filename", "path"];
const NESTED = ["result", "event", "contact", "item", "data", "conversation", "message", "task", "project"];
// Bookkeeping that changes nothing about what happens. Everything else is said, or the sentence is marked as incomplete.
const TECHNICAL_KEY = /^(acknowledgeRemoteWrite|surface|windowInstanceId|controllerInstanceId|generation|revision|digest)$/u;
const ZONE_KEY = /^(timezone|startTimezone|endTimezone)$/u;
const technical = (key, value) => (TECHNICAL_KEY.test(key) && (typeof value !== "object" || value === null)) || (ZONE_KEY.test(key) && value === systemTimeZone());
const isEmpty = (value) => value === null || value === "" || (typeof value === "object" && !Object.keys(value).length);
const MAX = 300;

/** Shortened text always ends in "…": showsAll() goes by it. */
export const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** "startAtUtc" -> "start", "bodyText" -> "message", "contactId" -> "contact". */
export function labelOf(key) {
  const k = String(key);
  if (START_KEY.test(k)) return "start";
  if (END_KEY.test(k)) return "end";
  if (/^body(Text|Html)?$|^text$|^content$/u.test(k)) return "message";
  return k.replace(/(Utc|At)$/u, "").replace(/Id$/u, "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[._-]+/gu, " ").toLowerCase().trim();
}

/** An ISO time as people say it, in the machine's time zone ("Thu 10 Dec, 4:00 pm"), with the year when it is another one. */
export function whenOf(value, { timeZone = systemTimeZone(), now = new Date() } = {}) {
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/u.test(text)) return null;
  const date = new Date(text.length === 10 ? `${text}T00:00:00` : text);
  if (Number.isNaN(date.getTime())) return null;
  const yearOf = (d) => new Intl.DateTimeFormat("en-GB", { year: "numeric", era: "short", ...(timeZone ? { timeZone } : {}) }).format(d);
  const opts = { weekday: "short", day: "numeric", month: "short", ...(yearOf(date) === yearOf(now) ? {} : { year: "numeric" }), ...(timeZone ? { timeZone } : {}) };
  const day = new Intl.DateTimeFormat("en-GB", opts).format(date).replace(",", "");
  if (text.length === 10) return day;
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) }).format(date).toLowerCase().replace(/\s/gu, " ");
  return `${day}, ${time}`;
}

/** A secret-looking input: never its text, but how much there is, so that a long text under such a name is noticed. */
function hiddenValue(value) {
  const length = (typeof value === "string" ? value : JSON.stringify(value) ?? "").length;
  return `(hidden, ${length} character${length === 1 ? "" : "s"})`;
}

const ADDRESS_KEY = /^(address|addresses|email|emails)$/iu;
const ONE_ADDRESS = /^([^<>@]*<)?[^\s@<>]+@[^\s@<>]+>?$/u;
const isText = (value) => typeof value === "string" && value.trim() !== "";
/** Every address an entry has: it goes to all of them. */
const addressesOf = (entry) => [...new Set(Object.entries(entry).filter(([key]) => ADDRESS_KEY.test(key)).flatMap(([, value]) => value).filter(isText).map((value) => value.trim()))];
/** The first ones that fit, and how many more there are. One is always said. */
function listOf(items, total = items.length) {
  let shown = 0, length = 0;
  while (shown < Math.min(items.length, 5) && (!shown || length + items[shown].length <= 120)) length += items[shown++].length + 2;
  return items.slice(0, shown).join(", ") + (total > shown ? ` and ${total - shown} more` : "");
}
/** A name is what somebody wrote; the addresses beside it say who it really is. */
const withAddress = (entry, name) => {
  const others = addressesOf(entry).filter((address) => address !== name);
  if (!others.length) return name;
  if (!isText(name)) return listOf(others);
  return ADDRESS_KEY.test(Object.keys(entry).find((key) => entry[key] === name) ?? "") ? listOf([name, ...others]) : `${clip(name, 60)} <${listOf(others)}>`;
};

/** One input value in plain words; null when there is nothing worth showing. */
function valueOf(value, key, opts) {
  if (value === undefined || value === null || value === "") return null;
  if (SECRET_KEY.test(String(key))) return hiddenValue(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return String(value);
  const several = typeof value === "string" ? value.split(/[,;]/u).map((part) => part.trim()).filter(Boolean) : [];
  if (several.length > 1 && several.every((part) => ONE_ADDRESS.test(part))) return valueOf(several, key, opts);
  if (typeof value === "string") return whenOf(value, opts) || `"${clip(value.replace(/\s+/gu, " ").trim(), 80)}"`;
  if (Array.isArray(value)) {
    const items = value.map((item) => (item && typeof item === "object"
      ? withAddress(item, [item.displayName, item.name, item.address, item.email, item.value, item.title].find((v) => v && typeof v !== "object") ?? null)
      : valueOf(item, key, opts))).filter(Boolean).map(String);
    if (!items.length) return value.length ? `${value.length} item${value.length === 1 ? "" : "s"}` : null;
    return listOf(items, value.length); // an item without a name counts as left out too
  }
  if (typeof value === "object") return item(value, opts);
  return null;
}

const item = (value, opts) => {
  const name = [...NAME_FIELDS.map((f) => value[f]).filter(isText), value.address, value.email, value.value].find((v) => v && typeof v !== "object") ?? null;
  const said = withAddress(value, name);
  return said === name ? valueOf(name, "", opts) : `"${said}"`; // never shortened: an address would be lost
};

/** The inputs a change sets, one level of nesting flattened ({patch: {title}} -> title). */
function inputsOf(params, depth = 0) {
  const out = [];
  if (!params || typeof params !== "object") return out;
  if (Array.isArray(params)) return [["value", params]];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || technical(key, value)) continue;
    if (value && typeof value === "object" && !Array.isArray(value) && !isEmpty(value) && depth === 0 && !NAME_FIELDS.some((f) => typeof value[f] === "string") && !SECRET_KEY.test(key)) {
      out.push(...inputsOf(value, depth + 1));
      continue;
    }
    out.push([key, value]);
  }
  return out;
}

/** What a step runs, as a catalogue id and its inputs, or null for tools with their own words. */
export function operationOf(toolName, args = {}) {
  if (toolName === "os_rpc_call" && typeof args?.method === "string") {
    return { id: `rpc:${args.method}`, method: args.method, params: args.params && typeof args.params === "object" ? args.params : args.params === undefined ? {} : { value: args.params } };
  }
  if (toolName === "os_semantic_ui" && args?.kind === "command" && typeof args?.id === "string") {
    const app = args.target?.appId || null;
    // Reading a state is described by the state, not by the reader.
    if (args.id === "app.state.read" && typeof args.value?.id === "string") return { id: app ? `app:${app}:${args.value.id}` : null, command: args.value.id, params: args.value.input && typeof args.value.input === "object" ? args.value.input : {} };
    const value = args.value;
    return { id: app ? `app:${app}:${args.id}` : null, command: args.id, params: value && typeof value === "object" && !Array.isArray(value) ? value : value === undefined ? {} : { value } };
  }
  return null;
}

/** The first sentence of an entry's description, as a short verb phrase ("Update an event"). */
function verbOf(entry, op) {
  const text = String(entry?.description || "").split(/(?<=[a-z0-9)"'])[.;:](\s|$)|\s\(/u)[0].trim();
  if (text) return clip(text.replace(/\s+by exact id$/iu, ""), 90);
  const name = (op.method || op.command || "").split(/[.:]/u).pop() || "";
  const words = name.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[._-]+/gu, " ").toLowerCase().trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Run a step";
}

/** The id input naming the thing a change touches, and the read that names it, if any. */
export function targetReadOf(op, entry, catalogue) {
  const params = op?.params || {};
  const keys = Object.keys(params).filter((k) => ID_KEY.test(k) && typeof params[k] === "string" && params[k]);
  if (!keys.length) return null;
  const pick = (key) => {
    if (entry?.check && (entry.checkInput || []).includes(key)) return entry.check;
    // Reads that take an app's id tell about its windows, its store page or what it saved, never which app it is.
    if (key === "appId") return null;
    for (const id of typeof catalogue?.ids === "function" ? catalogue.ids() : []) {
      const other = catalogue.get(id);
      if (other?.source === "rpc" && other.check && Array.isArray(other.checkInput) && other.checkInput.length === 1 && other.checkInput[0] === key) return other.check;
    }
    return null;
  };
  for (const key of keys) {
    const method = pick(key);
    if (method) return { key, method, params: { [key]: params[key] } };
  }
  return null;
}

/** The name in a read's result: its title, subject or display name. */
export function nameIn(result) {
  const seen = [result];
  for (const k of NESTED) if (result && typeof result === "object" && result[k] && typeof result[k] === "object") seen.push(result[k]);
  for (const obj of seen) {
    if (!obj || typeof obj !== "object") continue;
    const name = NAME_FIELDS.map((f) => obj[f]).find((v) => typeof v === "string" && v.trim());
    if (name) return clip(name.trim(), 80);
  }
  return null;
}

/** Steps whose card already says exactly what happens in its own words (AgentToolRegistry.describeAction). */
export function hasOwnWords(toolName, args = {}) {
  if (toolName === "os_rpc_call") return ["TerminalRpc.writeInput", "TerminalRpc.createSession"].includes(args?.method);
  if (toolName === "os_semantic_ui") return ["app.menu.invoke", "office.writer.save-docx-as", "browser.page.fill", "browser.page.submit"].includes(args?.id);
  return true;
}

/** Which days of a repeating event a change is for: ", only Fri 14 Mar, 9:00 am". Empty when the inputs don't say. */
function daysOf({ scope, eventId } = {}, opts) {
  if (![undefined, null, "event", "following", "series"].includes(scope)) return ""; // a value without words stays an input
  if (scope === "series") return ", every day of it";
  const key = /_(\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?)$/u.exec(String(eventId ?? ""))?.[1], day = key && whenOf(key, opts);
  if (!day) return "";
  return scope === "following" ? `, ${day} and all later days` : `, only ${day}`;
}

/**
 * The card's sentence for one step: what will happen, to what, with which values.
 * @param {{op: object, entry?: object, target?: string|null, timeZone?: string, ids?: boolean, named?: string|null}} input
 *   `ids`: say ids too, except `named`, the one whose thing is the target
 */
export function plainAction({ op, entry = null, target = null, timeZone, ids = false, named: namedId = null } = {}) {
  if (!op) return null;
  const opts = { timeZone };
  // Only Calendar's own calls: what a scope means to another app is not known, so there it is said like any input.
  const ofCalendar = /^(?:rpc:CalendarRpc\.|app:org\.appmage\.Calendar:)/u.test(op.id || "");
  const days = target && ofCalendar ? daysOf(op.params, opts) : "";
  // The days are said with the event's name, so the scope is not said again; "event" without a day is just that event.
  // Only this one scope: one inside a group of values is an input of its own.
  const scopeSaid = target && ofCalendar && op.params?.eventId && (days || op.params.scope === "event");
  const inputs = inputsOf(scopeSaid ? { ...op.params, scope: undefined } : op.params);
  const shown = [];
  let start = null;
  for (const [key, value] of inputs) {
    // An id means nothing to a person: the thing it names is the target, read by its name.
    // `ids`: the card has to say to what it happens, so an id nobody has a name for is said as it is.
    if (ID_KEY.test(key) && (typeof value === "string" || Array.isArray(value)) && (!ids || key === namedId)) continue;
    // A group of values without a name of its own is said to be there; an emptied one is said to be empty.
    const said = isEmpty(value) ? "empty" : valueOf(value, key, opts) ?? "…";
    if (labelOf(key) === "start" && start === null) { start = said; continue; }
    shown.push(`${labelOf(key)}: ${said}`);
  }
  const named = target ? `"${target}"${days}` : null;
  let lead;
  if (named && start) lead = `Move ${named} to ${start}`;
  else {
    lead = `${verbOf(entry, op)}${named ? `: ${named}` : ""}`;
    if (start) shown.unshift(`start: ${start}`);
  }
  const sentence = `${lead}${shown.length ? ` (${shown.join("; ")})` : ""}`;
  if (sentence.length <= MAX) return sentence;
  // Too long: whoever it goes to comes first and is never cut off.
  const addressed = shown.filter((text) => /[^\s@]@[^\s@]/u.test(text));
  if (!addressed.length) return clip(sentence, MAX);
  const head = `${lead} (${addressed.join("; ")}`;
  const rest = shown.filter((text) => !addressed.includes(text));
  return rest.length ? clip(`${head}; ${rest.join("; ")})`, Math.max(MAX, head.length + 1)) : `${head})`;
}

/** True when an entry of a list, or a group of values, has more in it than its name and addresses, which is all that is said of it. */
function saysMore(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(saysMore);
  const named = [value.displayName, value.name, value.address, value.email, value.value, value.title].find((v) => v && typeof v !== "object");
  return Object.entries(value).some(([key, inner]) => inner !== undefined && inner !== null && inner !== "" && inner !== named
    && !(ADDRESS_KEY.test(key) && [inner].flat().every(isText)) && !technical(key, inner));
}

/** What the sentence of each tool says (AgentToolRegistry.describeAction). A tool or an input that is not here is not said. */
const READS = { names: 1, regex: 1, limit: 1, count: 1, language: 1, timeRange: 1, categories: 1, maxChars: 1, includeMenus: 1, target: 1, current_site: 1 };
const SAID = {
  run_shell_command: ["command", "cwd", "secret_env", "yield_ms"],
  secret_type: ["name", "job_id"], secret_generate: ["name", "site"], secret_fill: ["name"], secret_show: ["name"], secret_list: ["current_site"],
  read_file: ["path"], list_directory: ["path"], delete_file: ["path"], grant_file_scope: ["path"],
  search_files: ["query", "path", ...Object.keys(READS)], search_memory: ["query", "limit"], search_conversation_history: ["query"], os_discover: ["operation", "reference", "query", ...Object.keys(READS)],
  web_search: ["query", ...Object.keys(READS)], web_fetch: ["url", "mode", "maxChars"],
  arrange_windows: ["layout", "app", "second_app"],
  send_message: ["agentId", "text"], followup_task: ["agentId", "text"], interrupt_agent: ["agentId", "text"], resume_agent: ["agentId", "text"], stop_agent: ["agentId"], close_agent: ["agentId"],
  spawn_agent: ({ name }) => (name ? ["name", "mode"] : ["task", "mode"]),
  phone_call: ["action", "target", "callId"],
  projects_read: ["operation", "projectId"], projects_write: ({ taskId, documentId }) => ["operation", "projectId", taskId ? "taskId" : documentId ? "documentId" : "attachmentId"],
  manage_triggers: ({ action, type, source }) => (action !== "create" ? ["action", "type", "triggerId"]
    : type !== "monitor" ? ["action", "type", "instruction"]
      : ["action", "type", "instruction", "source", source === "command" ? "command" : source === "file" ? "path" : "unit", ...(source === "file" ? [] : ["pattern"])]),
};
const SEMANTIC_TARGET = ["appId", "surface", "controllerInstanceId", "generation", "windowInstanceId"];
const only = (value, keys) => !value || typeof value !== "object" || Object.entries(value).every(([key, inner]) => inner === undefined || inner === null || keys.includes(key));

/**
 * Whether a tool's sentence leaves out something it was given. It goes by the name of each input, so an input nobody has
 * thought of counts as left out. `named`: the id input whose thing the sentence names.
 */
export function leavesOut(toolName, args = {}, { named = null, ids = false } = {}) {
  const given = Object.fromEntries(Object.entries(args || {}).filter(([key, value]) => value !== undefined && value !== null && key !== "approval"));
  const op = operationOf(toolName, given);
  if (toolName === "os_rpc_call" && hasOwnWords(toolName, given)) {
    return !only(given, ["method", "params"]) || !only(given.params, given.method === "TerminalRpc.writeInput" ? ["data", "sessionId"] : given.params?.command ? ["command", "profile", "cwd"] : []);
  }
  if (toolName === "os_semantic_ui") {
    if (!only(given.target, SEMANTIC_TARGET)) return true;
    if (given.id === "app.menu.invoke" && given.menuApproval) return !only(given, ["target", "kind", "id", "operation", "menuApproval"]);
    if (!only(given, ["target", "kind", "id", "value", ...(given.kind === "command" && given.operation !== "activate" ? [] : ["operation"])])) return true;
    if (given.id === "office.writer.save-docx-as") return false;
    if (given.id === "browser.page.fill" || given.id === "browser.page.submit") {
      return !Array.isArray(given.value?.fields) || !only(given.value, ["fields", "agree"]) || !given.value.fields.every((field) => only(field, ["ref", "text", "value", "checked"]));
    }
    if (!op) return given.value !== undefined;
  } else if (toolName === "os_rpc_call" && !only(given, ["method", "params"])) return true;
  if (op) {
    return inputsOf(op.params).some(([key, value]) => (ID_KEY.test(key) && (typeof value === "string" || Array.isArray(value)) ? key !== named && !ids : !SECRET_KEY.test(key) && saysMore(value)));
  }
  const said = typeof SAID[toolName] === "function" ? SAID[toolName](given) : SAID[toolName];
  if (said) return Object.entries(given).some(([key, value]) => !said.includes(key) && !(toolName === "run_shell_command" && key === "unsandboxed" && value === false));
  return Object.keys(given).length > 0;
}

/** The sentence for a request to approve: it ends in "…" when it leaves something out (showsAll goes by that). */
export function requestSentence(toolName, args, sentence, options) {
  const text = String(sentence ?? "");
  // A tool without words of its own is shown as its name and all its inputs.
  if (text === `${toolName}(${JSON.stringify(args || {})})` || !showsAll(toolName, text) || !leavesOut(toolName, args, options)) return text;
  return `${text} …`;
}

/** A copy of a step's inputs for showing (card, activity rows): secret-looking values replaced. */
export function redactSecrets(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && v !== null && v !== undefined && v !== "" && typeof v !== "boolean" ? hiddenValue(v) : redactSecrets(v, depth + 1)]));
}

/** Their sentence names the file, counts the actions or gives the reason; what is written, planned or run is only in the card. */
const SENTENCE_IS_PART = new Set(["request_permissions", "write_file", "edit_file", "run_privileged"]);

/**
 * Whether a card's sentence says all there is to say. It does not when something in it was shortened, or when it only
 * names or counts what it stands for. Then it is approved where the whole request is shown.
 */
export function showsAll(toolName, description) {
  return !SENTENCE_IS_PART.has(toolName) && !/…|\band \d+ more\b|\b\d+ items?\b/u.test(String(description ?? ""));
}
