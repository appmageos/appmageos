// One check for every web address a call of the Assistant opens, whatever tool, RPC, os-cfg line or app
// command it is named in, and in every run mode. An address carries what is written into it, so what counts
// is who wrote it, not what it looks like. Opening one is a plain read when it is:
//
//   - an address the person wrote in this conversation (or in the wake-up they set);
//   - a result of a web search in this conversation;
//   - a link on a page read in this conversation, while nothing private has been read in it;
//   - written by the Assistant before it has read anything at all from outside or from the person's things;
//   - a search or lookup on one of a few large sites, or the front page of a site the person named;
//   - on this machine (a page being developed): nothing leaves.
//
// Anything else is outward: a card in Assisted, the reviewer in Auto, refused in Locked. The person's own
// url rules still answer first. The same holds for the sandbox's os-cfg broker and the CLI runtimes.
// Where a request may connect to at all is another question: helpers/vetted-fetch.js.
import path from "node:path";
import { declaredMode, declaredValues } from "../../permissions/DeclaredPaths.js";
import { osCfgCommand, osCfgMethods, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { PUBLIC_SUFFIXES, GOOGLE_HOSTS } from "./PublicHosts.js";
import { SOURCES, asksForNotifications, kindsAskedFor, judged } from "./PrivateReads.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";

/** The inputs of the Assistant's own tools that hold an address. */
export const TOOL_DESTINATIONS = Object.freeze({
  web_fetch: { url: "fetch" },
  show: { url: "none" }, // drawn as text; a picture is loaded and a link opened only by the person's click
  request_sandbox_access: { target: "none" }, // a host grant is outward itself
});

/**
 * The Assistant's own tools whose finished runs answer only with our own words: fixed texts, numbers, ids and what
 * the call was given (arrange_windows: a layout and app ids). An operation says the same of itself with
 * `returns: "own"` (app-spec §11.3.1). Every other result counts as read, however short it is.
 */
const OWN_ANSWERS = new Set(["os_cfg_list_rpc_methods", "check_permission", "permissions_status", "avatar_control", "end_voice",
  "show", "arrange_windows", "request_permissions", "request_sandbox_access", "grant_file_scope", "write_file", "edit_file", "delete_file"]);
const OWN_LOOKUPS = new Set(["facts", "docs_list", "docs_get"]); // os_discover; its live lists name what is on screen
const REMEMBERED = 5000;

// Large public sites whose search and article addresses the Assistant writes itself in everyday requests ("find
// it on YouTube"). Only these pages: none of them passes the address on to another site.
const EVERYDAY_PAGES = Object.freeze([
  [GOOGLE_HOSTS, /^\/(?:search$|maps(?:\/(?:search|place|dir)(?:\/|$)|$))/u],
  [/^(?:www\.|m\.)?youtube\.com$/u, /^\/(?:results|watch)$/u],
  [/^[a-z-]{2,12}(?:\.m)?\.wikipedia\.org$/u, /^\/(?:wiki\/|w\/index\.php$)/u],
  [/^(?:www\.)?bing\.com$/u, /^\/(?:search|images\/search|maps)$/u],
  [/^duckduckgo\.com$/u, /^\/$/u],
  [/^www\.openstreetmap\.org$/u, /^\/(?:search|directions)$/u],
  [/^developer\.mozilla\.org$/u, /^\/[a-zA-Z-]+\/(?:docs\/|search$)/u],
]);
/** The usual parts of a site a person names by its name alone. Any other subdomain could carry words. */
const USUAL_PARTS = /^(?:www|web|m|mail|docs|news)\./u;
/** A search that would jump to another site by itself ("!g x", "\x", I'm feeling lucky). */
const JUMPS = (url) => url.searchParams.has("btnI") || [...url.searchParams.values()].some((value) => /^\s*[!\\]|(?:^|\s)!\w|:\/\//u.test(value));

/** One spelling per address: no fragment, https for http, no default port, no closing slash. */
export function sameAddress(text) {
  let raw = String(text ?? "").trim();
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(raw) || /^[\w.-]+:\d+(?:\/|$)/u.test(raw)) raw = `https://${raw}`;
  let url;
  try { url = new URL(raw); } catch { return null; }
  url.hash = "";
  if (url.protocol === "http:") { const port = url.port; url.protocol = "https:"; if (port) url.port = port; }
  return url.href.replace(/\/(?=$|\?)/u, "");
}

/** The addresses in a text a person wrote, with or without https://. */
export function addressesIn(text) {
  const found = String(text ?? "").match(/https?:\/\/[^\s<>"'`]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d+)?(?:\/[^\s<>"'`]*)?/giu) || [];
  return found.map((address) => { // "(see https://x.example/a)." -- the closing marks belong to the sentence
    let out = address.replace(/[.,;:!?]+$/u, "");
    while (/[)\]]$/u.test(out) && (out.match(/[)\]]/gu)?.length || 0) > (out.match(/[([]/gu)?.length || 0)) out = out.slice(0, -1).replace(/[.,;:!?]+$/u, "");
    return out;
  });
}

/**
 * Where a message that is not the person's own comes from ("job", "trigger", "subagent", "harness", ...), or null.
 * A turn that something else than the person started is outside also when nobody named a source for it.
 */
export function outsideSource(row) {
  if (row?.source) return String(row.source);
  if (row?.harnessNote || row?.harness) return "harness";
  if (row?.wakeKind && row.wakeKind !== "user") return row.wakeKind === "subagent" ? "task" : String(row.wakeKind);
  return null;
}

/**
 * What the person wrote in a stored message: their own words, or, for a wake-up, a job or a sub-agent's task, the
 * words they gave when they set it up, else null. Those are kept beside the message (`setUpWords`); they are
 * never read out of the text, which may quote a file, a page or a program.
 */
export function personsWords(row) {
  if (row?.role !== "user" || typeof row.content !== "string") return null;
  const source = outsideSource(row);
  if (source === "harness") return null;
  if (source) return typeof row.setUpWords === "string" && row.setUpWords.trim() ? row.setUpWords : null;
  return /^\[TRIGGER FIRED\]/u.test(row.content) ? null : row.content;
}

/**
 * Whether nothing in a stored conversation came from outside it: each reply was kept with the mark that nothing
 * had been read when it was given (`readNothing`). A reply without the mark counts as one that brought something.
 */
export const readNothing = (history) => (history || []).every((row) => row?.role === "user" || row?.readNothing === true);

/**
 * Whose texts stored messages hold: a message the person did not write alone, and what each reply was kept with
 * (`outsideFrom`). A reply without a mark may hold anything, so it counts.
 */
export function textsIn(rows) {
  const from = new Set();
  for (const row of rows || []) {
    if (row?.role === "user") {
      if (!row.harnessNote && row.source !== "harness" && personsWords(row) !== row.content) from.add(SOURCES.message);
    } else if (row?.readNothing !== true) for (const source of Array.isArray(row?.outsideFrom) ? row.outsideFrom : [SOURCES.earlier]) from.add(String(source));
  }
  return [...from];
}

const words = (text) => String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** A run that did not finish may answer with the words of whatever stopped it. */
const failed = (value) => value?.ok === false || value?.success === false || (value?.error !== undefined && value?.error !== null) || value?.outcomeUnknown === true;

/** Whether this call's answer holds nothing anybody else wrote. Told by declaration only: what says nothing is read. */
export async function answersOwn(toolName, args, value, { declarationOf = async () => null } = {}) {
  if (failed(value)) return false;
  if (OWN_ANSWERS.has(toolName)) return true;
  if (toolName === "os_discover") return OWN_LOOKUPS.has(args?.operation);
  const operations = realOperations(toolName, args);
  if (!operations.length) return false;
  for (const { id, code } of operations) if (!id || code !== undefined || (await declarationOf(id))?.returns !== "own") return false;
  return true;
}

/** What one conversation has been given and has read, for judging the addresses and the private things it opens. */
export class AddressTrail {
  /** @param {AddressTrail|null} parent the conversation that started this one (a sub-agent's) */
  constructor(parent = null) {
    this.parent = parent;
    this.given = new Set(parent?.given || []);
    this.found = new Set(parent?.found || []);
    this.links = new Set();
    this.names = new Set(parent?.names || []);
    this.pages = new Set(parent?.pages || []); // sites open in front of the person when they wrote
    this.readOutside = Boolean(parent?.readOutside); // anything written by somebody else
    this.readPrivate = Boolean(parent?.readPrivate); // anything of the person's
    this.sources = new Set(parent?.sources || []); // whose texts are in the conversation, for private reads (PrivateReads.js)
    this.site = parent?.site || null; // the last web site among them
    this.asked = new Set(parent?.asked || []); // the kinds of their things the person asked for, or said yes to
  }

  /** Words of the person's own message. */
  person(text) {
    for (const address of addressesIn(text)) this._add(this.given, address);
    for (const kind of kindsAskedFor(text)) this.asked.add(kind);
    if (asksForNotifications(text)) this.asked.add("notifications");
    const said = words(judged(text));
    for (const [i, word] of said.entries()) { this.names.add(word); if (said[i + 1]) this.names.add(word + said[i + 1]); }
  }

  /** The page in front of the person when they wrote: "this form" means the one on it. */
  page(origin) {
    try { if (this.pages.size < REMEMBERED) this.pages.add(new URL(origin).hostname); } catch { /* no page */ }
  }

  /**
   * Why putting the person's details into this page is more than a local change, or null: what a field gets, the
   * page's own programs can read at once. It stays local on a site the person named or had in front of them.
   */
  fillingElsewhere(address) {
    let url;
    try { url = new URL(address); } catch { return "the page could not be identified"; }
    const host = url.hostname;
    if (["file:", "about:", "appmage:"].includes(url.protocol) || ["localhost", "127.0.0.1", "[::1]"].includes(host) || host.endsWith(".localhost")) return null;
    if (!this.readOutside) return null;
    const theirs = [...[...this.given].map((known) => { try { return new URL(known).hostname; } catch { return ""; } }), ...this.pages].filter(Boolean).map((name) => name.replace(USUAL_PARTS, ""));
    if (theirs.some((name) => host === name || host.endsWith(`.${name}`))) return null;
    const labels = host.split(".");
    const site = labels.slice(PUBLIC_SUFFIXES.has(labels.slice(-2).join(".")) ? -3 : -2).join(".");
    return this._named(site) ? null : `${host} is not a site you named or had open`;
  }

  /** Something was read whose words are not the person's: from here on an address the Assistant writes may carry it. */
  read({ outside = true, personal = true } = {}) {
    this.readOutside ||= outside;
    this.readPrivate ||= personal;
  }

  /** A text of somebody else's is in the conversation from here on, also in a summary of it. */
  heardFrom(source) {
    if (!source) return;
    if (Object.values(SOURCES).includes(source)) this.sources.add(source); else this.site = source;
  }

  /** Whose texts the conversation holds, to be kept with a reply. */
  heard() {
    return [...this.sources, ...(this.site ? [this.site] : [])];
  }

  /** Whose text may be behind a read of this kind, or null when the read is the person's own wish. */
  steers(kind) {
    if (this.asked.has(kind)) return null;
    return this.site || [...this.sources].findLast((source) => source !== SOURCES[kind]) || null;
  }

  /** A sub-agent's record, brought up to date with the conversation it works for: what that one was given and has read. */
  follow(parent) {
    if (!parent) { this.heardFrom(SOURCES.earlier); return this.read(); }
    this.parent = parent;
    for (const set of ["given", "found", "names", "sources", "asked", "pages"]) for (const item of parent[set]) this[set].add(item);
    this.site ||= parent.site;
    this.read({ outside: parent.readOutside, personal: parent.readPrivate });
  }

  /**
   * What one call brought into the conversation. `own`: its answer is our own words (answersOwn). `kinds`: what of
   * the person's it read (privateKindsOf); one that ran although it had to be asked about was agreed to.
   * `source`: whose text it is (sourceOf).
   */
  result(toolName, args, value, { own = false, kinds = [], source = null } = {}) {
    if (!value || value.refused || value.notRun || value.interrupted) return;
    for (const kind of kinds) if (this.steers(kind)) this.asked.add(kind);
    if (!own) this.heardFrom(source);
    if (toolName === "web_search") {
      for (const item of value.results || []) { this._add(this.found, item?.url); if (this.parent) this.parent._add(this.parent.found, item?.url); }
      return this.read({ personal: false });
    }
    if (toolName === "web_fetch") {
      for (const link of String(value.content || "").matchAll(/\]\((https?:\/\/[^\s)]+)\)/gu)) this._add(this.links, link[1]);
      if (value.url) this._add(this.links, value.url);
      return this.read({ personal: false });
    }
    if (!own) this.read();
  }

  /** Why opening this address is more than a read, in words for the person; null when it is a plain one. */
  outward(address) {
    const text = String(address ?? "").trim();
    const known = sameAddress(text);
    let url;
    try { url = new URL(known); } catch { return null; } // words to search for, or nothing to open
    if (["about:", "appmage:", "file:"].includes(url.protocol)) return null; // file: is the path gate's
    if (/^(?:javascript|data|blob|vbscript|view-source):$/u.test(url.protocol)) return "the address is not that of a page";
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost")) return null;
    if (!/^[a-z][a-z0-9+.-]*:/iu.test(text) && !/[.[]/u.test(url.hostname)) return null; // one word: the Browser searches for it
    if (this.given.has(known) || this.found.has(known)) return null;
    if (!this.readOutside || (!this.readPrivate && this.links.has(known))) return null;
    if (!url.username && !url.password && !url.port) {
      if (EVERYDAY_PAGES.some(([host, page]) => host.test(url.hostname) && page.test(url.pathname)) && !JUMPS(url) && !/https?:|%3a%2f%2f/iu.test(url.pathname)) return null;
      if (url.pathname === "/" && !url.search && this._named(url.hostname)) return null;
    }
    return `the Assistant wrote the address ${url.hostname} itself`;
  }

  /** "open github": github.com, www.bbc.co.uk; "open google mail": mail.google.com. */
  _named(hostname) {
    const labels = hostname.replace(USUAL_PARTS, "").split(".");
    const site = labels.length === 2 ? !PUBLIC_SUFFIXES.has(hostname) : labels.length === 3 && PUBLIC_SUFFIXES.has(labels.slice(1).join("."));
    return site && this.names.has(labels[0].replace(/-/gu, ""));
  }

  _add(set, address) {
    const known = address ? sameAddress(address) : null;
    if (known && set.size < REMEMBERED) set.add(known);
  }
}

/** The commands that put values into a web page without sending it. */
const FILLS = new Set(["browser.page.type", "browser.page.fill"]);
export const fillsPage = (toolName, args) => toolName === "os_semantic_ui" && args?.kind === "command" && FILLS.has(args.id);

/** Stands for an address the shell puts together when the line runs. */
const COMPUTED = "data:computed-by-the-shell";

/** Whether one of these methods declares an input that is opened as an address. */
async function opensAddresses(methods, declarationOf) {
  for (const method of methods) if (Object.values((await declarationOf(`rpc:${method}`))?.destinations || {}).some((mode) => mode !== "none")) return true;
  return false;
}

/** Every address one call opens, as written. */
export async function addressesOfCall(toolName, args = {}, { declarationOf = async () => null } = {}) {
  // What the operation says it opens, and every other address in its inputs unless it says "none" for that one.
  const ofOperation = async ({ id, params, code }) => {
    const declared = (id ? await declarationOf(id) : null)?.destinations;
    return [...new Set([
      ...declaredValues(params, declared).filter((item) => item.mode !== "none").map((item) => item.value),
      ...addressShaped(params).filter((item) => declaredMode(declared, item.key) !== "none").map((item) => item.value),
      ...(code ? addressesIn(code).filter((address) => /:\/\//u.test(address)) : []),
    ])];
  };
  const own = TOOL_DESTINATIONS[toolName];
  if (own) return declaredValues(args, own).filter((item) => item.mode !== "none").map((item) => item.value);
  if (RPC_TOOLS.has(toolName) || toolName === "os_semantic_ui") return (await Promise.all(realOperations(toolName, args).map(ofOperation))).flat();
  if (toolName !== "run_shell_command") return [];
  const out = [];
  for (const part of parseCommandLine(String(args?.command ?? "")).commands) {
    const { argv, later = [] } = part;
    const command = argv.length && path.basename(argv[0]) === "os-cfg" ? osCfgCommand(part) : null;
    if (!command) continue; // a program in the sandbox has the network its profile allows
    const fetches = command.path[0] === "web" && command.path[1] === "fetch";
    const call = rpcCallOf(part);
    // A word the shell still changes may become any address, if the command opens one at all or the word is part of one.
    if (later.length && !call && (fetches || later.some((at) => argv[at].includes("://")) || await opensAddresses(osCfgMethods(part), declarationOf))) out.push(COMPUTED);
    const rest = argv.slice(1).filter((_word, at) => !later.includes(at + 1));
    if (call) {
      if (call.unreadable) out.push(COMPUTED);
      out.push(...await addressesOfCall("os_rpc_call", { method: call.method, params: call.params }, { declarationOf }));
    } else if (fetches) out.push(...rest.slice(2).filter((word) => /[.:]/u.test(word)).map((word) => word.replace(/^--?url=/u, "")));
    else for (const word of rest) if (/:\/\//u.test(word)) out.push(...addressesIn(word));
  }
  return out;
}

/** Every text at any depth that is written as an address: [{ key, value }]. */
function addressShaped(value, key = "", out = []) {
  if (typeof value === "string") { if (/^\s*(?:[a-z][a-z0-9+.-]*:\/\/|javascript:|data:)/iu.test(value)) out.push({ key, value }); }
  else if (Array.isArray(value)) for (const item of value) addressShaped(item, `${key}[]`, out);
  else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) addressShaped(item, key ? `${key}.${name}` : name, out);
  return out;
}

/**
 * Why this call is outward because of an address it opens, or null.
 * @param {AddressTrail|null} trail the conversation's; without one nobody is known to have given an address
 * @param {boolean} computed the call comes from a program, which may have put anything into the address
 */
export async function outwardAddress(toolName, args, { trail = null, computed = false, declarationOf } = {}) {
  const addresses = await addressesOfCall(toolName, args, { declarationOf });
  if (!addresses.length) return null;
  let judge = trail;
  if (!judge || computed) { judge = new AddressTrail(trail); judge.read(); }
  for (const address of addresses) {
    const why = judge.outward(address);
    if (why) return why;
  }
  return null;
}
