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
// Inputs that say how, not what: left out of the card.
const QUIET_KEY = /^(scope|acknowledgeRemoteWrite|notifyAttendees|view|limit|offset|threadId|surface|target|windowInstanceId|generation|kind|operation|revision|timezone|startTimezone|endTimezone|allDay)$/u;
const MAX = 300;

const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** "startAtUtc" -> "start", "bodyText" -> "message", "contactId" -> "contact". */
export function labelOf(key) {
  const k = String(key);
  if (START_KEY.test(k)) return "start";
  if (END_KEY.test(k)) return "end";
  if (/^body(Text|Html)?$|^text$|^content$/u.test(k)) return "message";
  return k.replace(/(Utc|At)$/u, "").replace(/Id$/u, "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[._-]+/gu, " ").toLowerCase().trim();
}

/** An ISO time as people say it, in the machine's time zone ("Thu 10 Dec, 4:00 pm"). */
export function whenOf(value, { timeZone = systemTimeZone() } = {}) {
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/u.test(text)) return null;
  const date = new Date(text.length === 10 ? `${text}T00:00:00` : text);
  if (Number.isNaN(date.getTime())) return null;
  const opts = { weekday: "short", day: "numeric", month: "short", ...(timeZone ? { timeZone } : {}) };
  const day = new Intl.DateTimeFormat("en-GB", opts).format(date).replace(",", "");
  if (text.length === 10) return day;
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) }).format(date).toLowerCase().replace(/\s/gu, " ");
  return `${day}, ${time}`;
}

/** One input value in plain words; null when there is nothing worth showing. */
function valueOf(value, key, opts) {
  if (value === undefined || value === null || value === "") return null;
  if (SECRET_KEY.test(String(key))) return "(hidden)";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return whenOf(value, opts) || `"${clip(value.replace(/\s+/gu, " ").trim(), 80)}"`;
  if (Array.isArray(value)) {
    const items = value.map((item) => (item && typeof item === "object"
      ? item.displayName || item.name || item.address || item.email || item.value || item.title || null
      : valueOf(item, key, opts))).filter(Boolean).map(String);
    if (!items.length) return value.length ? `${value.length} item${value.length === 1 ? "" : "s"}` : null;
    return clip(items.slice(0, 5).join(", ") + (items.length > 5 ? ` and ${items.length - 5} more` : ""), 120);
  }
  if (typeof value === "object") return item(value, opts);
  return null;
}

const item = (value, opts) => {
  const name = NAME_FIELDS.map((f) => value[f]).find((v) => typeof v === "string" && v.trim()) || value.address || value.email || value.value;
  return name ? valueOf(String(name), "", opts) : null;
};

/** The inputs a change sets, one level of nesting flattened ({patch: {title}} -> title). */
function inputsOf(params, depth = 0) {
  const out = [];
  if (!params || typeof params !== "object" || Array.isArray(params)) return out;
  for (const [key, value] of Object.entries(params)) {
    if (QUIET_KEY.test(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value) && depth === 0 && !NAME_FIELDS.some((f) => typeof value[f] === "string") && !SECRET_KEY.test(key)) {
      out.push(...inputsOf(value, depth + 1));
      continue;
    }
    out.push([key, value]);
  }
  return out;
}

/** What a step runs, as a catalogue id and its inputs, or null for tools with their own words. */
export function operationOf(toolName, args = {}) {
  if ((toolName === "os_rpc_call" || toolName === "os_cfg_call_rpc") && typeof args?.method === "string") {
    return { id: `rpc:${args.method}`, method: args.method, params: args.params && typeof args.params === "object" ? args.params : {} };
  }
  if (toolName === "os_semantic_ui" && args?.kind === "command" && typeof args?.id === "string") {
    const app = args.target?.appId || null;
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

/**
 * The card's sentence for one step: what will happen, to what, with which values.
 * @param {{op: object, entry?: object, target?: string|null, timeZone?: string}} input
 */
export function plainAction({ op, entry = null, target = null, timeZone } = {}) {
  if (!op) return null;
  const opts = { timeZone };
  const inputs = inputsOf(op.params);
  const shown = [];
  let start = null;
  for (const [key, value] of inputs) {
    // An id means nothing to a person: the thing it names is the target, read by its name.
    if (ID_KEY.test(key) && (typeof value === "string" || Array.isArray(value))) continue;
    const said = valueOf(value, key, opts);
    if (said === null) continue;
    if (labelOf(key) === "start" && start === null) { start = said; continue; }
    shown.push(`${labelOf(key)}: ${said}`);
  }
  const named = target ? `"${target}"` : null;
  let lead;
  if (named && start) lead = `Move ${named} to ${start}`;
  else {
    lead = `${verbOf(entry, op)}${named ? `: ${named}` : ""}`;
    if (start) shown.unshift(`start: ${start}`);
  }
  const sentence = `${lead}${shown.length ? ` (${shown.join("; ")})` : ""}`;
  return clip(sentence, MAX);
}

/** A copy of a step's inputs for showing (card, activity rows): secret-looking values replaced. */
export function redactSecrets(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && v !== null && v !== undefined && v !== "" && typeof v !== "boolean" ? "(hidden)" : redactSecrets(v, depth + 1)]));
}
