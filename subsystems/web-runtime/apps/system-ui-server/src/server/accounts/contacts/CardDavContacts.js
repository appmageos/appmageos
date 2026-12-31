// The contacts of a CardDAV account (RFC 6352, sync by RFC 6578), for the providers that have one; the calls are those of
// ContactOutbox and UnifiedContactsService. A contact's id is its path at the server, "read:" before it in an address book that may only
// be read.
import { DavClient, findPrincipal, propfind, versionOf, xmlText, DAV_NAMESPACES } from "../dav/DavClient.js";
import { MOST_PAGES, incompleteAnswer } from "../../helpers/sync-loss-guard.js";
import { VcardDocument } from "./vcardDocument.js";

const PER_READ = 50, CHANGE_TRIES = 4;
const READ_ONLY = "read:";
const CALLS = ["fetchContacts", "contactsGone", "contactsOwner", "canWriteContact", "readContact", "createContact", "updateContact", "deleteContact"];
const isGone = (error) => [404, 410].includes(error.status);
const lastPart = (href) => href.split("/").at(-1);
/** What the server has of a contact: { document, contact } (both null: no contact), or `unread`: it is there, but its text can't be read. */
function cardOf(client, text, etag) {
  try {
    if (VcardDocument.unreadable(text)) throw new Error("The card is not whole");
    const document = VcardDocument.parse(text), contact = document?.toContact(null, etag) || null;
    if (contact) contact.photoUrl = ownPicture(client, contact.photoUrl);
    return { document, contact, etag: etag || null, unread: false };
  } catch { return { document: null, contact: null, etag: etag || null, unread: true }; }
}
/** A picture at an address is asked for from the account's own server only: whoever wrote the card would see when it is looked at. */
function ownPicture(client, address) {
  if (!address || address.startsWith("data:")) return address;
  try { return client.url(address).href; } catch { return null; }
}
const addressOf = (id) => (id.startsWith(READ_ONLY) ? id.slice(READ_ONLY.length) : id);

/** Gives an account's provider the contacts that `contacts` reads and writes; returns them. */
export function provideContacts(provider, contacts) {
  for (const name of CALLS) provider[name] = (...args) => contacts[name](...args);
  return contacts;
}

export class CardDavContacts {
  /** @param {(serverUrl: string) => string[]} places where to look for the account's address books, first to last */
  constructor({ places = (serverUrl) => [serverUrl, new URL("/.well-known/carddav", serverUrl).href, new URL("/", serverUrl).href], log = null } = {}) {
    this.places = places;
    this.log = log;
  }

  #principal(client) { return findPrincipal(client, this.places(client.serverUrl), "No contacts were found at this address"); }

  /** Whose contacts these are: the address of the person's own entry at the server. */
  async contactsOwner(credentials) { return this.#principal(new DavClient(credentials)); }

  /** The address books: [{ href, writable, prefix }]; an id of a contact in it starts with `prefix`. */
  async books(client) {
    const principal = await this.#principal(client);
    const [who] = await client.multi("PROPFIND", principal, propfind("card:addressbook-home-set"));
    const homes = who?.props.at("card:addressbook-home-set")?.all("d:href").map((node) => client.url(node.text.trim(), client.url(principal)).href) || [];
    if (!homes.length) throw Object.assign(new Error("No contacts were found at this address"), { status: 404 });
    const items = (await Promise.all(homes.map((home) => client.multi("PROPFIND", home, propfind("d:resourcetype", "d:current-user-privilege-set"), "1")))).flat();
    return items.filter(({ props }) => props.at("d:resourcetype", "card:addressbook")).map(({ href, props }) => {
      const granted = props.at("d:current-user-privilege-set")?.all("d:privilege").flatMap((node) => node.children.map((child) => child.name));
      const writable = !granted || granted.some((name) => ["d:all", "d:write", "d:write-content"].includes(name)), own = href.replace(/\/?$/u, "/");
      return { href: own, writable, prefix: `${writable ? "" : READ_ONLY}${own}` };
    });
  }

  /** Whether there are contacts at the account's address; rejects as the other calls do. */
  async check(credentials) { await this.books(new DavClient(credentials)); }

  /** What changed since `cursor` (a mark for each address book), or everything. See GoogleProvider.fetchContacts for the answer. */
  async fetchContacts(credentials, cursor = null) {
    const client = new DavClient(credentials), before = cursor ? JSON.parse(cursor) : {}, now = {}, contacts = [], deletedIds = [], completeFor = [];
    const books = await this.books(client), endless = [];
    for (const { href, prefix } of books) {
      try {
        const changed = new Map();
        // `again`: cards that couldn't be read the last time.
        const known = before[prefix], again = known?.again || [];
        let mark = known?.mark ?? (typeof known === "string" ? known : null), complete = !mark, compared = false;
        for (let more = true, page = 1; more; page += 1) {
          if (page > MOST_PAGES) throw Object.assign(incompleteAnswer("The server's list of changes has no end"), { endless: true });
          const changes = await client.changes(href, mark);
          if (changes.everything) { complete = true; changed.clear(); this.log?.warn?.("Contacts sync mark expired, reading everything"); }
          for (const name of changes.changed) changed.set(lastPart(name), true);
          for (const name of changes.removed) changed.set(lastPart(name), false);
          // Without a list of changes, one that is missing in the server's list is asked for; an empty list has to be a whole one.
          if (changes.listed) { compared = true; complete ||= !changes.listed.length; }
          ({ mark, more } = changes);
        }
        for (const name of complete ? [] : again) if (!changed.has(name)) changed.set(name, true);
        const cards = await this.#read(client, href, [...changed].filter(([, there]) => there || (compared && !complete)).map(([name]) => name)), own = [], unread = [];
        for (const name of changed.keys()) {
          const card = cards.get(name), contact = card?.contact;
          if (contact) own.push({ ...contact, providerContactId: `${prefix}${name}` });
          else if (card?.unread) unread.push(name);
          else if (!complete) deletedIds.push(`${prefix}${name}`);
        }
        contacts.push(...own);
        if (complete) completeFor.push(prefix);
        if (unread.length) this.log?.warn?.("Contacts could not be read and stay as they are", { count: unread.length });
        now[prefix] = unread.length ? { mark, again: unread } : mark;
      } catch (error) {
        // An address book that can't be read now takes nothing away, and doesn't stop the others: one shared with the account, or one whose list never ends.
        if (error.endless) endless.push(error); else if (![403, 404].includes(error.status)) throw error;
        this.log?.warn?.("An address book could not be read", { status: error.status, code: error.code });
        if (before[prefix]) now[prefix] = before[prefix];
      }
    }
    if (endless.length && endless.length === books.length) throw endless[0];
    // One that is no longer there, or may be written now, takes its contacts along. It is remembered, without a mark: when its contacts are
    // still there although it isn't listed, the next sync asks again.
    for (const prefix of Object.keys(before)) if (!books.some((book) => book.prefix === prefix)) { completeFor.push(prefix); now[prefix] = null; }
    return { contacts, deletedIds, completeFor, nextSyncCursor: JSON.stringify(now) };
  }

  /** Which of these contacts the server doesn't have. Throws when it doesn't answer. */
  async contactsGone(credentials, ids) {
    const client = new DavClient(credentials), books = await this.books(client), byBook = new Map(), gone = [];
    for (const id of ids) { const prefix = id.slice(0, id.lastIndexOf("/") + 1); byBook.set(prefix, [...byBook.get(prefix) || [], id]); }
    for (const [prefix, own] of byBook) {
      const href = addressOf(prefix);
      if (!books.some((book) => book.prefix === prefix)) {
        // It may be written now, or not any more: its contacts are there under their other ids. Or the server neither lists it nor lets it be read.
        const away = books.some((book) => book.href === href) || await client.multi("PROPFIND", href, propfind("d:resourcetype")).then(() => false, (error) => { if (isGone(error) || error.status === 403) return true; throw error; });
        if (away) { gone.push(...own); continue; }
      }
      const cards = await this.#read(client, href, own.map(lastPart));
      gone.push(...own.filter((id) => { const card = cards.get(lastPart(id)); return !card || (!card.document && !card.unread); }));
    }
    return gone;
  }

  /** name → { document (null: no contact), etag, unread (it is there, but its text isn't whole) } of the cards the server still has. */
  async #read(client, book, names) {
    const out = new Map();
    for (let from = 0; from < names.length; from += PER_READ) {
      const asked = names.slice(from, from + PER_READ), answered = new Set();
      const items = await client.multi("REPORT", book, `<card:addressbook-multiget ${DAV_NAMESPACES}><d:prop><d:getetag/><card:address-data/></d:prop>${asked.map((name) => `<d:href>${xmlText(new URL(client.url(`${book}${name}`)).pathname)}</d:href>`).join("")}</card:addressbook-multiget>`);
      for (const { href, status, props } of items) {
        const data = props.at("card:address-data")?.text;
        if (data) out.set(lastPart(href), cardOf(client, data, props.value("d:getetag")));
        if (data || isGone({ status })) answered.add(lastPart(href));
      }
      // A server that leaves one out of its answer didn't say that it is gone.
      for (const name of asked.filter((item) => !answered.has(item))) {
        const card = await this.#get(client, `${book}${name}`).catch((error) => { if (isGone(error)) return null; throw error; });
        if (card) out.set(name, card);
      }
    }
    return out;
  }

  async #get(client, href) {
    const { text, headers } = await client.request("GET", href, { headers: { Accept: "text/vcard" } });
    return cardOf(client, text, headers.etag);
  }

  /** The card of a contact, to change it. */
  async #card(client, id) {
    const card = await this.#get(client, addressOf(id));
    if (card.unread) throw Object.assign(new Error("The server's card can't be read"), { status: 422 });
    if (!card.document) throw Object.assign(new Error("The account no longer has this contact"), { status: 404 });
    return card;
  }

  /** The contact as the server has it now. */
  async #contact(client, id) {
    return { ...(await this.#card(client, id)).contact, providerContactId: id };
  }

  /** The contact as the server has it now; null when it is not there. */
  async readContact(credentials, id) {
    return this.#contact(new DavClient(credentials), id).catch((error) => { if (isGone(error)) return null; throw error; });
  }

  canWriteContact(id) { return !String(id || "").startsWith(READ_ONLY); }

  async createContact(credentials, change, { clientId, maybeMade = false, onlyFind = false } = {}) {
    const client = new DavClient(credentials), books = (await this.books(client)).filter((book) => book.writable);
    if (maybeMade) for (const { prefix } of books) {
      const there = await this.#contact(client, `${prefix}${clientId}.vcf`).catch((error) => { if (isGone(error)) return null; throw error; }) || await this.#byUid(client, prefix, clientId);
      if (there) return there;
    }
    if (onlyFind) return null;
    if (!books.length) throw Object.assign(new Error("No address book of this account can be written"), { status: 403 });
    const [{ prefix }] = books, id = `${prefix}${clientId}.vcf`, document = VcardDocument.create(clientId);
    document.apply(change);
    try { await this.#put(client, id, document, { "If-None-Match": "*" }); }
    catch (error) { if (error.status !== 412) throw error; } // sent before, and the answer was lost
    try { return await this.#contact(client, id); }
    catch (error) {
      if (!isGone(error)) throw error;
      const there = await this.#byUid(client, prefix, clientId); // a server that gives names of its own
      if (there) return there;
      throw Object.assign(new Error("The server doesn't show the new contact yet"), { status: 503 });
    }
  }

  async #byUid(client, prefix, uid) {
    const items = await client.multi("REPORT", prefix, `<card:addressbook-query ${DAV_NAMESPACES}><d:prop><d:getetag/></d:prop><card:filter><card:prop-filter name="UID"><card:text-match collation="i;octet" match-type="equals">${xmlText(uid)}</card:text-match></card:prop-filter></card:filter></card:addressbook-query>`, "1")
      .catch((error) => { if ([400, 403, 404, 405, 415, 501].includes(error.status)) return []; throw error; });
    const found = items.find(({ status }) => status !== 404);
    return found ? this.#contact(client, `${prefix}${lastPart(found.href)}`) : null;
  }

  #put(client, id, document, headers) { return client.request("PUT", addressOf(id), { body: document.toString(), headers: { "Content-Type": "text/vcard; charset=utf-8", ...headers } }); }

  /** Puts the change into the card as the server has it now; once more when somebody else changed it in between. */
  async updateContact(credentials, id, change) {
    const client = new DavClient(credentials);
    try {
      for (let attempt = 1; ; attempt += 1) {
        const { document, contact, etag } = await this.#card(client, id);
        if (!document.apply(change)) return { ...contact, providerContactId: id };
        try { await this.#put(client, id, document, { "If-Match": versionOf(etag) || "*" }); return await this.#contact(client, id); }
        catch (error) {
          if (error.status !== 412) throw error;
          if (attempt === CHANGE_TRIES) throw Object.assign(new Error("The contact keeps being changed at the server"), { status: 503 });
        }
      }
    } catch (error) {
      if (isGone(error)) throw Object.assign(new Error("The account no longer has this contact"), { code: "CONTACT_GONE", status: error.status });
      throw error;
    }
  }

  /** `there`: what readContact said. When the server has another version by now, nothing is deleted (CONTACT_CHANGED). */
  async deleteContact(credentials, id, _renew = null, _account = null, there = null) {
    const version = versionOf(there?.etag);
    await new DavClient(credentials).request("DELETE", addressOf(id), { headers: version ? { "If-Match": version } : {} }).catch((error) => {
      if (error.status === 412) throw Object.assign(new Error("The contact was changed at the server"), { code: "CONTACT_CHANGED", status: 412 });
      if (!isGone(error)) throw error;
    });
  }
}
