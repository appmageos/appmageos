// Requests to a WebDAV server with the account's password: over TLS (or on the local network, accountServerUrl), never to a host the
// server's own name doesn't cover, and never repeated by itself.
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { accountHttp } from "../accountHttp.js";
import { accountServerUrl } from "../accountPrivacy.js";
import { incompleteAnswer } from "../../helpers/sync-loss-guard.js";

const MAX_REDIRECTS = 5;
const READS = new Set(["GET", "HEAD", "OPTIONS", "PROPFIND", "REPORT"]);
const NAMESPACES = { "DAV:": "d", "urn:ietf:params:xml:ns:caldav": "c", "urn:ietf:params:xml:ns:carddav": "card", "http://calendarserver.org/ns/": "cs", "http://apple.com/ns/ical/": "ical" };
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const plain = (text) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/giu, (all, hex, dec, name) => {
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return name ? ENTITIES[name] ?? all : code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
});
export const xmlText = (text) => String(text).replace(/[&<>"]/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[char]));

/** How a request names the version it means: without the mark a proxy puts there when it packs the answer (RFC 9110, 13.1.1). */
export const versionOf = (etag) => etag?.replace(/^W\//u, "") || null;

/** For the outermost element of a request: the prefixes `propfind` and its like use. */
export const DAV_NAMESPACES = Object.entries(NAMESPACES).map(([space, prefix]) => `xmlns:${prefix}="${space}"`).join(" ");
export const propfind = (...names) => `<d:propfind ${DAV_NAMESPACES}><d:prop>${names.map((name) => `<${name}/>`).join("")}</d:prop></d:propfind>`;
export const notFound = (error) => [404, 405, 410, 501].includes(error.status);

/** An XML element: `name` with the short prefix of its namespace (d: DAV, c: CalDAV, card: CardDAV), children and text. */
class XmlNode {
  constructor(name, attributes = {}) { Object.assign(this, { name, attributes, children: [], text: "" }); }
  all(name) { return this.children.filter((child) => child.name === name); }
  /** The first element at a path of names. */
  at(...path) { return path.reduce((node, name) => node?.children.find((child) => child.name === name), this) || null; }
  value(...path) { return this.at(...path)?.text.trim() || ""; }
}

/** The answer of a DAV server. A document type (and with it entities of its own) is refused, and so is an answer that was cut off. */
export function readXml(source) {
  const root = new XmlNode(""), open = [[root, NAMESPACES_NONE]];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!(\w+)|<\/([^>\s]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/gu;
  for (const [, data, declaration, close, name, attributes, empty, text] of source.matchAll(token)) {
    const [parent, spaces] = open.at(-1);
    if (declaration) throw new Error("The server sent XML with a document type");
    if (data !== undefined) parent.text += data;
    else if (text !== undefined) parent.text += plain(text);
    else if (close) { if (open.length > 1) open.pop(); }
    else if (name) {
      const own = Object.fromEntries([...attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)].map((item) => [item[1], plain(item[2] ?? item[3])]));
      const inside = { ...spaces };
      for (const [key, value] of Object.entries(own)) if (key === "xmlns" || key.startsWith("xmlns:")) inside[key.slice(6)] = value;
      const [local, prefix = ""] = name.split(":").reverse(), space = inside[prefix] || "";
      const node = new XmlNode(`${NAMESPACES[space] || space}:${local}`, own);
      parent.children.push(node);
      if (!empty) open.push([node, inside]);
    }
  }
  if (open.length > 1) throw incompleteAnswer("The server's answer was cut off");
  return root;
}
const NAMESPACES_NONE = Object.freeze({});

/** Whether the server at `from` may send the account's password on to `to`: itself, or over TLS another host of the same name. */
function sameServer(from, to) {
  if (to.protocol === from.protocol && to.host === from.host) return true;
  if (to.hostname === from.hostname) return to.protocol === "https:";
  if (from.protocol !== "https:" || to.protocol !== "https:" || net.isIP(from.hostname) || net.isIP(to.hostname)) return false;
  const labels = from.hostname.split("."), shared = labels.length > 2 ? labels.slice(1) : labels;
  // "co.uk" and the like are no name of anybody.
  return shared.length > 1 && shared.at(-2).length > 3 && to.hostname.endsWith(`.${shared.join(".")}`);
}

/** What a server that wants no plain password asks for (RFC 7616), or null: { realm, nonce, opaque, algorithm, qop }. */
function digestQuestion(header) {
  const [, text] = /\bDigest\s+(.*)/isu.exec(header || "") || [], out = {};
  for (const [, key, quoted, bare] of (text || "").matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/gu)) out[key.toLowerCase()] ??= quoted ?? bare;
  const algorithm = (out.algorithm || "MD5").toUpperCase();
  return out.nonce && out.realm !== undefined && ["MD5", "SHA-256"].includes(algorithm) && (!out.qop || /\bauth\b(?!-)/u.test(out.qop)) ? { ...out, algorithm } : null;
}

export class DavClient {
  constructor({ serverUrl, username, password } = {}) {
    if (!serverUrl || !username || !password) throw Object.assign(new Error("The account has no server address or password"), { status: 401 });
    this.serverUrl = serverUrl;
    this.base = accountServerUrl(serverUrl);
    Object.assign(this, { username, password, strangers: new Map() });
    this.basic = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  }

  /** The address of a link of the server's, refused when it leads elsewhere. */
  url(link, from = this.base) {
    const url = accountServerUrl(new URL(link, from));
    if (!sameServer(this.base, url)) throw Object.assign(new Error("The server sent this account to another server"), { code: "other-server" });
    return url;
  }

  /** How an address is kept: its path, or all of it when it is on another host than the account's. */
  short(url) { return url.origin === this.base.origin ? url.pathname : url.href; }

  #authorization(method, url) {
    if (!this.digest) return this.basic;
    const { realm, nonce, opaque, algorithm, qop } = this.digest, uri = `${url.pathname}${url.search}`, count = (this.digest.count = (this.digest.count || 0) + 1).toString(16).padStart(8, "0"), own = randomBytes(12).toString("hex");
    const hash = (...items) => createHash(algorithm === "MD5" ? "md5" : "sha256").update(items.join(":")).digest("hex");
    const response = hash(hash(this.username, realm, this.password), nonce, ...(qop ? [count, own, "auth"] : []), hash(method, uri));
    return `Digest username="${this.username.replace(/["\\]/gu, "\\$&")}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}", algorithm=${algorithm}${qop ? `, qop=auth, nc=${count}, cnonce="${own}"` : ""}${opaque === undefined ? "" : `, opaque="${opaque}"`}`;
  }

  /**
   * In the local network without encryption anybody there can read a plain password. So a request goes without one until the server
   * asks for a sign-in: only that question says which way it takes. Some servers don't ask but refuse, or show a stranger less: those
   * get a made-up sign-in (#asksStranger), and a server that asks then is signed in to.
   * A server that takes no plain password, or gives a new question, is answered once.
   */
  async #send(method, url, options) {
    const send = (headers = { Authorization: this.#authorization(method, url) }) => accountHttp(url, { ...options, method, headers: { ...options.headers, ...headers } });
    if (url.protocol === "http:" && !this.digest && !this.takesPlain) {
      let answer = null, refusal = null;
      try { answer = await send({}); } catch (error) { if (!error.status) throw error; refusal = error; }
      if (refusal?.status === 401) { if (!this.#heard(refusal)) throw refusal; }
      // A redirect comes before any sign-in, and a change that a server took from a stranger is done.
      else if ((answer && (answer.status >= 300 || !READS.has(method))) || (!await this.#asksStranger(url) && !this.digest && !this.takesPlain)) { if (refusal) throw refusal; return answer; }
    }
    try { return await send(); }
    catch (error) {
      const question = error.status === 401 ? digestQuestion(error.headers?.["www-authenticate"]) : null;
      if (!question || (this.digest && question.stale?.toLowerCase() !== "true")) throw error;
      this.digest = question;
      return send();
    }
  }

  /** Keeps what a 401 asks for: false when that is no way this computer knows, so nothing is sent. */
  #heard(refusal) {
    const header = refusal.headers?.["www-authenticate"], question = digestQuestion(header);
    if (question) this.digest = question; else if (/(?:^|,)\s*Basic\b/iu.test(header || "")) this.takesPlain = true;
    return Boolean(this.digest || this.takesPlain);
  }

  /** Whether the server asks for a sign-in in a folder when somebody it can't know tries one; asked once for each folder, and again after no answer. */
  #asksStranger(url) {
    const folder = url.origin + url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
    if (!this.strangers.has(folder)) {
      const asked = this.#tryStranger(url);
      this.strangers.set(folder, asked);
      asked.catch(() => this.strangers.delete(folder));
    }
    return this.strangers.get(folder);
  }

  async #tryStranger(url) {
    const madeUp = `Basic ${Buffer.from(`anonymous:${randomBytes(12).toString("hex")}`).toString("base64")}`;
    try { await accountHttp(url, { method: "PROPFIND", headers: { Depth: "0", Authorization: madeUp } }); return false; }
    catch (error) {
      if (!error.status || error.status === 429 || error.status >= 500) throw error; // it says nothing about a sign-in: the list may be a stranger's
      return error.status === 401 && this.#heard(error);
    }
  }

  /** One request. Resolves with { status, headers, text, url } for every 2xx, after the redirects of the server; anything else rejects as in accountHttp. */
  async request(method, link, { headers = {}, body = null, timeoutMs = 30_000 } = {}) {
    let url = this.url(link);
    for (let hop = 0; ; hop += 1) {
      const answer = await this.#send(method, url, { body, timeoutMs, headers });
      if (answer.status < 300) return Object.assign(answer, { url });
      if (!answer.headers.location || hop === MAX_REDIRECTS) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: 404 });
      url = this.url(answer.headers.location, url);
    }
  }

  /** PROPFIND or REPORT: [{ href (path), status, props }] of a 207, with the whole answer as `.root` and its address as `.url`. */
  async multi(method, link, body, depth = "0") {
    const { status, text, url } = await this.request(method, link, { body: `<?xml version="1.0" encoding="utf-8"?>${body}`, headers: { Depth: depth, "Content-Type": "application/xml; charset=utf-8" } });
    if (status !== 207) throw Object.assign(new Error("This address is not a calendar or contacts server"), { status: 404 });
    const root = readXml(text).at("d:multistatus");
    if (!root) throw Object.assign(new Error("This address is not a calendar or contacts server"), { status: 404 });
    const items = root.all("d:response").map((response) => {
      const code = (node) => Number(/\s(\d{3})\b/u.exec(` ${node?.value("d:status") || ""}`)?.[1]) || null;
      const good = response.all("d:propstat").filter((part) => (code(part) ?? 200) < 300).flatMap((part) => part.at("d:prop")?.children || []);
      const props = new XmlNode("d:prop");
      props.children = good;
      return { href: this.short(this.url(response.value("d:href"), url)), status: code(response), props };
    });
    return Object.assign(items, { root, url });
  }

  /** What changed in a collection since a mark (null: everything): { changed, removed, listed (all there are, when the server says it), mark, more, everything (the server no longer knew the mark) }. */
  async changes(collection, mark = null) {
    try { return { ...await this.#changesSince(collection, mark), everything: false }; }
    catch (error) {
      // The server no longer knows how far this computer is (RFC 6578, valid-sync-token).
      if (!mark || ![400, 403, 409, 410, 412].includes(error.status) || (error.status === 403 && !/valid-sync-token/u.test(error.text || ""))) throw error;
      return { ...await this.#changesSince(collection, null), everything: true };
    }
  }

  /** { changed, removed (paths), mark, more } since a mark: by the server's own list, or by comparing what each object's version was. */
  async #changesSince(collection, mark) {
    if (!mark?.startsWith("etags:")) {
      const token = mark?.slice("sync:".length) || "";
      try {
        const items = await this.multi("REPORT", collection, `<d:sync-collection ${DAV_NAMESPACES}><d:sync-token>${xmlText(token)}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`);
        const next = items.root.value("d:sync-token"), own = this.short(this.url(collection));
        const objects = items.filter(({ href }) => href !== own);
        if (next) return { changed: objects.filter(({ status }) => ![404, 410].includes(status)).map(({ href }) => href), removed: objects.filter(({ status }) => [404, 410].includes(status)).map(({ href }) => href), mark: `sync:${next}`, more: items.some(({ href, status }) => href === own && status === 507) && next !== token };
      } catch (error) {
        // Without that report (or with one it can't answer from the beginning) the versions are compared.
        if (token || ![400, 403, 404, 405, 415, 422, 501].includes(error.status)) throw error;
      }
    }
    const before = mark?.startsWith("etags:") ? JSON.parse(mark.slice("etags:".length)) : {};
    const items = await this.multi("PROPFIND", collection, propfind("d:getetag", "d:resourcetype"), "1");
    // The collection itself is always in its list, and 507 says that the list ends early (RFC 5689).
    if (!items.length || items.some(({ status }) => status === 507)) throw incompleteAnswer("The server's list is not complete");
    // One that is listed without its version is there: it keeps the version known here.
    const now = Object.fromEntries(items.filter(({ status, props }) => ![404, 410].includes(status) && !props.at("d:resourcetype", "d:collection")).map(({ href, props }) => [href, props.value("d:getetag") || before[href]]).filter(([, version]) => version));
    return { changed: Object.keys(now).filter((href) => now[href] !== before[href]), removed: Object.keys(before).filter((href) => !(href in now)), listed: Object.keys(now), mark: `etags:${JSON.stringify(now)}`, more: false };
  }
}

/** The address of the account's own entry at the server, from the first of the places that knows it. */
export async function findPrincipal(client, places, missing) {
  let last = null;
  for (const place of places) {
    try {
      const [item] = await client.multi("PROPFIND", place, propfind("d:current-user-principal", "d:principal-URL"));
      const link = item?.props.value("d:current-user-principal", "d:href") || item?.props.value("d:principal-URL", "d:href");
      if (link) return client.url(link, client.url(place)).href;
    } catch (error) { if (!notFound(error) && error.status !== 403) throw error; if (last?.status !== 403) last = error; } // many a server forbids its top folder
  }
  throw last || Object.assign(new Error(missing), { status: 404 });
}
