// A People API in memory: the rules of Google's that contact changes depend on. Nothing leaves the test.
import { providerAnswerError } from "../../src/server/accounts/accountFailure.js";

const answer = (status, message, reason) => providerAnswerError(status, { error: { message, status: reason } });

const PARTS = ["honorificPrefix", "givenName", "middleName", "familyName", "honorificSuffix"];

export class FakePeople {
  constructor() { this.people = new Map(); this.others = []; this.log = []; this.version = 0; this.serial = 0; this.pageSize = 2; this.minVersion = 0; this.fail = null; this.owner = "ada"; this.cut = null; }

  add(fields, resourceName = `people/c${++this.serial}`) { return this.#store(resourceName, fields); }
  /** A change made on the phone. */
  change(resourceName, fields) { return this.#store(resourceName, { ...this.people.get(resourceName), ...fields }); }
  remove(resourceName) { this.people.set(resourceName, { resourceName, version: ++this.version, metadata: { deleted: true } }); }
  live() { return [...this.people.values()].filter((person) => !person.metadata.deleted); }
  named(name) { return this.live().find((person) => person.names?.[0]?.displayName === name); }

  #store(resourceName, fields) {
    const version = ++this.version, etag = `e${version}`;
    const names = fields.names?.map((name) => ({ ...name, displayName: name.unstructuredName ?? (PARTS.some((part) => name[part]) ? PARTS.map((part) => name[part]).filter(Boolean).join(" ") : name.displayName) }));
    const person = { ...fields, ...(names ? { names } : {}), resourceName, version, etag, metadata: { sources: [{ type: "CONTACT", id: resourceName, etag, updateTime: new Date(Date.UTC(2026, 0, 1) + version * 1000).toISOString() }] } };
    this.people.set(resourceName, person);
    return person;
  }

  /** Puts this service behind a provider. `fail(method, path)` may throw; { lost: true } does the work and loses the answer. */
  attach(provider, t) {
    const own = Object.fromEntries(["_httpGet", "_httpPost", "_httpPatch", "_httpDelete"].map((name) => [name, Object.getOwnPropertyDescriptor(provider, name)]));
    const handle = (method) => async (url, a, b, c) => {
      const { pathname, searchParams } = new URL(url), path = pathname.replace(/^\/(?:v1\/)?/u, "");
      this.log.push(`${method} ${path}`);
      const failure = this.fail?.(method, path);
      if (failure && !failure.lost) throw failure;
      const token = method === "GET" || method === "DELETE" ? a : c;
      if (token !== "good") throw answer(401, "Request had invalid authentication credentials", "UNAUTHENTICATED");
      const result = this.#serve(method, path, searchParams, method === "POST" || method === "PATCH" ? JSON.parse(a) : null);
      if (failure?.lost) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      return structuredClone(result);
    };
    provider._httpGet = handle("GET"); provider._httpPost = handle("POST"); provider._httpPatch = handle("PATCH"); provider._httpDelete = handle("DELETE");
    t.after(() => { for (const [name, descriptor] of Object.entries(own)) if (descriptor) Object.defineProperty(provider, name, descriptor); else delete provider[name]; });
  }

  #serve(method, path, query, body) {
    if (path === "oauth2/v3/userinfo") return { sub: this.owner };
    if (path === "otherContacts") return this.others.length ? { otherContacts: this.others.slice(0, this.cut ?? undefined), totalSize: this.others.length } : {};
    if (path === "people:batchGet") {
      return { responses: query.getAll("resourceNames").map((name) => { const person = this.people.get(name); return person && !person.metadata.deleted ? { requestedResourceName: name, person } : { requestedResourceName: name, status: { code: 5 } }; }) };
    }
    if (path === "people/me/connections") {
      const token = query.get("syncToken"), since = token ? Number(/^sync(\d+)$/u.exec(token)?.[1] ?? NaN) : null;
      if (token && !(since >= this.minVersion)) throw answer(400, "Sync token is expired.", "FAILED_PRECONDITION");
      const all = [...this.people.values()].filter((person) => person.version <= (this.listedUpTo ?? Infinity) && (token ? person.version > since : !person.metadata.deleted)).slice(0, this.cut ?? undefined);
      const from = Number(query.get("pageToken") || 0), connections = all.slice(from, from + this.pageSize);
      const next = from + this.pageSize < all.length ? { nextPageToken: String(from + this.pageSize) } : query.get("requestSyncToken") ? { nextSyncToken: `sync${this.version}` } : {};
      return { ...(connections.length ? { connections } : {}), ...next };
    }
    if (method === "POST" && path === "people:createContact") return this.add(body);
    const [name, action] = path.split(":"), person = this.people.get(name);
    if (method === "DELETE" && action === "deleteContact") { if (person && !person.metadata.deleted) this.remove(name); return { success: true }; }
    if (!person || person.metadata.deleted) throw answer(404, "Requested entity was not found.", "NOT_FOUND");
    if (method === "GET") return person;
    if (!body.metadata?.sources?.length) throw answer(400, "person.metadata.sources is required", "INVALID_ARGUMENT");
    if (body.metadata.sources[0].etag !== person.etag) throw answer(400, "Request person.etag is different than the current person.etag.", "FAILED_PRECONDITION");
    const fields = query.get("updatePersonFields").split(",");
    return this.change(name, Object.fromEntries(fields.map((field) => [field, body[field] || []])));
  }
}
