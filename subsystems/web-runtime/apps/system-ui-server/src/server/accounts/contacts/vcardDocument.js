// A contact of an online address book (vCard 3.0 and 4.0, RFC 2426 and 6350; 2.1 is read too), read and changed without losing what
// this program doesn't know.
import { ContactsAggregationEngine as Engine } from "../../contacts/ContactsAggregationEngine.js";
import { Property, decoded, escapeText, fold, readComponent, unescapeText } from "../dav/contentLines.js";

const PHOTO_CHARS = 700_000;
const base = (item) => item.name.slice(item.name.lastIndexOf(".") + 1);
const group = (item) => item.name.slice(0, Math.max(0, item.name.lastIndexOf(".")));
/** The parts of a value that has several, divided by ";". */
const parts = (value) => value.replace(/\\[\s\S]|;/gu, (found) => (found === ";" ? "\u0000" : found)).split("\u0000").map((part) => unescapeText(part).trim());
const types = (item) => item.params.filter(([key]) => key === "TYPE").flatMap(([, value]) => value.replaceAll("\"", "").toLowerCase().split(",")).filter(Boolean);
function quotedPrintable(text, charset) {
  const bytes = Buffer.from(text.replace(/=([0-9a-f]{2})/giu, (_all, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1");
  try { return new TextDecoder(charset || "utf-8").decode(bytes); } catch { return bytes.toString("utf8"); }
}

/** What a kind of value is called here and on a card. The first that fits wins. */
const LABELS = {
  TEL: [["homeFax", "home", "fax"], ["workFax", "work", "fax"], ["fax", "fax"], ["pager", "pager"], ["mobile", "cell"], ["mobile", "iphone"], ["main", "main"], ["work", "work"], ["home", "home"]],
  EMAIL: [["work", "work"], ["personal", "home"]],
  ADR: [["work", "work"], ["home", "home"]],
  URL: [["work", "work"], ["home", "home"]],
};
const NAMED = new Set(["home", "work", "fax", "pager", "cell", "iphone", "main"]);

export class VcardDocument {
  constructor(card) { this.card = card; }

  /** Whether the text is no whole card: empty, cut off, or another page. Not the same as "no contact". */
  static unreadable(text) { return !/^BEGIN:VCARD\s*$/imu.test(text) || !/^END:VCARD\s*$/imu.test(text); }

  /** null for what isn't a person's or a company's card: a list of contacts, or text that can't be read. */
  static parse(source) {
    let text = String(source);
    // vCard 2.1 writes types without a name, and long texts in quoted-printable over several lines.
    if (/^VERSION:2\.1\s*$/imu.test(text)) {
      text = text.replace(/^([^\r\n]*ENCODING=QUOTED-PRINTABLE[^\r\n]*?)=\r?\n/gimu, function join(_all, line) { return `${line}\u0000`; });
      while (/\u0000[^\r\n]*=\r?\n/u.test(text)) text = text.replace(/(\u0000[^\r\n]*)=\r?\n/gu, "$1");
      text = text.replaceAll("\u0000", "").replace(/^([\w.-]+)((?:;[^:;\r\n]+)+):/gmu, (_all, name, params) => `${name}${params.replace(/;([\w-]+)(?=;|$)/gu, (_one, type) => (/^(?:QUOTED-PRINTABLE|BASE64|8BIT|7BIT)$/iu.test(type) ? `;ENCODING=${type}` : `;TYPE=${type}`))}:`);
    }
    const card = readComponent(text, "VCARD");
    if (!card || card.props.some((item) => ["KIND", "X-ADDRESSBOOKSERVER-KIND"].includes(base(item)) && /^group$/iu.test(item.value.trim()))) return null;
    return new VcardDocument(card);
  }

  static create(uid) {
    const document = VcardDocument.parse("BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//AppMageOS//Contacts//EN\r\nEND:VCARD");
    document.card.set("UID", escapeText(uid));
    return document;
  }

  toString() { return `${this.card.lines().map(fold).join("\r\n")}\r\n`; }

  get version() { return this.#all("VERSION")[0]?.value.trim() || "3.0"; }
  /** All values of a kind, the preferred ones first. */
  #all(name) {
    const rank = (item) => Number(item.param("PREF")) || (types(item).includes("pref") ? 1 : 101);
    return this.card.props.filter((item) => base(item) === name && item.value.trim()).map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => item);
  }
  #raw(item) { return /^quoted-printable$/iu.test(item?.param("ENCODING")) ? quotedPrintable(item.value, item.param("CHARSET")) : item?.value || ""; }
  #text(item) { return unescapeText(this.#raw(item)).trim(); }
  #phone(item) { return /^tel:/iu.test(item.value) ? decoded(item.value.trim().slice(4)).replace(/;.*$/u, "") : this.#text(item); }
  /** Street, more of it, box, then place, region, code and country: one line for each, as Google writes them. */
  #address(item) { const [box, more, street, ...place] = parts(this.#raw(item)); return [street, more, box, ...place].filter(Boolean).join("\n"); }
  /** YYYY-MM-DD, or --MM-DD without a year; "" for a date that is only described. */
  #birthday(item) {
    const [, year, month, day] = /^(\d{4}|-)-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])(?:T.*)?$/iu.exec(item?.value.trim() || "") || [];
    return day ? `${year === item.param("X-APPLE-OMIT-YEAR") ? "-" : year}-${month}-${day}` : "";
  }
  #own(item) { return group(item) ? this.card.props.find((other) => other.name === `${group(item)}.X-ABLABEL`) : null; }

  #label(item) {
    const own = this.#text(this.#own(item)), known = /^_\$!<(.+)>!\$_$/u.exec(own)?.[1].toLowerCase(), kinds = known ? [known === "mobile" ? "cell" : known] : types(item);
    if (own && !known) return own;
    return LABELS[base(item)].find(([, ...all]) => all.every((type) => kinds.includes(type)))?.[0] || "other";
  }

  #name() {
    const full = this.#text(this.#all("FN")[0]);
    if (full) return full;
    const [family, given, middle, before, after] = parts(this.#raw(this.#all("N")[0]));
    return [before, given, middle, family, after].filter(Boolean).join(" ") || this.#companies()[0]?.name || "";
  }

  /** [{ name, title, org, role }]: a company with the job title of the same group, else of the same place. */
  #companies() {
    const titles = this.#all("TITLE"), out = this.#all("ORG").map((org) => ({ org, name: parts(this.#raw(org))[0] }));
    const take = (find) => { const at = titles.findIndex(find); return at < 0 ? null : titles.splice(at, 1)[0]; };
    for (const item of out) item.role = group(item.org) ? take((title) => group(title) === group(item.org)) : null;
    for (const item of out) item.role ||= take(() => true);
    return [...out, ...titles.map((role) => ({ org: null, name: "", role }))].map((item) => ({ ...item, title: this.#text(item.role) }));
  }

  #photo() {
    const item = this.#all("PHOTO")[0], value = item?.value.trim() || "";
    if (!item || value.length > PHOTO_CHARS) return null;
    if (/^https:\/\//iu.test(value) || /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/iu.test(value)) return value;
    const kind = { "/9j/": "jpeg", iVBO: "png", R0lG: "gif", UklG: "webp" }[value.slice(0, 4)], bytes = value.replace(/\s/gu, "");
    return kind && /^(?:b|base64)$/iu.test(item.param("ENCODING")) && /^[a-z0-9+/=]+$/iu.test(bytes) ? `data:image/${kind};base64,${bytes}` : null;
  }

  setPhoto(kind, encoded) {
    this.#drop(this.#all("PHOTO"));
    this.card.props.push(this.version.startsWith("4") ? new Property("PHOTO", [], `data:image/${kind};base64,${encoded}`) : new Property("PHOTO", [["ENCODING", "b"], ["TYPE", kind.toUpperCase()]], encoded));
  }

  /** The contact as the Contacts service takes it. */
  toContact(providerContactId, etag) {
    const phones = this.#all("TEL").map((item) => ({ value: this.#phone(item), label: this.#label(item) })), emails = this.#all("EMAIL").map((item) => ({ value: this.#text(item), label: this.#label(item) }));
    return {
      providerContactId, etag: etag || null,
      // REV is not kept by every program, and a DAV server's list is never older than its last answer.
      updatedAt: null,
      clientId: this.#text(this.#all("UID")[0]).replace(/^urn:uuid:/iu, "") || null,
      name: this.#name() || emails[0]?.value || phones[0]?.value || "?", photoUrl: this.#photo(), phones, emails,
      organizations: this.#companies().map(({ name, title }) => ({ name, title })), notes: this.#all("NOTE").map((item) => ({ text: this.#text(item) })),
      addresses: this.#all("ADR").map((item) => ({ address: this.#address(item), label: this.#label(item) })), websites: this.#all("URL").map((item) => ({ value: this.#text(item), label: this.#label(item) })),
      birthday: this.#birthday(this.#all("BDAY")[0]) || null,
    };
  }

  /** Puts in what was changed here (ContactOutbox.payload); false when the card has all of it already. */
  apply({ set = {}, removed = {} }) {
    const before = this.toString(), name = set.name?.[0]?.value?.trim();
    if (name && name !== this.#name()) this.#rename(name);
    this.#list("TEL", "phone", set, removed, (item) => this.#phone(item));
    this.#list("EMAIL", "email", set, removed, (item) => this.#text(item));
    this.#list("ADR", "postal_address", set, removed, (item) => this.#address(item));
    this.#list("URL", "website", set, removed, (item) => this.#text(item));
    this.#setBirthday(set.birthday?.[0]?.value, removed.birthday || []);
    this.#setCompanies(set.organization || [], new Set(removed.organization || []));
    this.#setNote(set.note || [], new Set(removed.note || []));
    if (this.toString() === before) return false;
    // Both are required (vCard 3.0), also for a contact without a name.
    if (!this.#all("FN").length) this.card.set("FN", escapeText(this.#name() || [...this.#all("EMAIL"), ...this.#all("TEL")].map((item) => this.#text(item))[0] || "?"));
    if (!this.card.props.some((item) => base(item) === "N") && !this.version.startsWith("4")) this.card.set("N", `${escapeText(this.#text(this.#all("FN")[0]))};;;;`);
    this.#replace("REV", new Date().toISOString().replace(/\.\d{3}/u, ""));
    return true;
  }

  #drop(items) {
    const gone = new Set(items);
    // What only describes the value (its label, the form of the address) goes with it.
    for (const item of items) if (group(item)) for (const other of this.card.props) if (group(other) === group(item) && ["X-ABLABEL", "X-ABADR"].includes(base(other))) gone.add(other);
    this.card.props = this.card.props.filter((item) => !gone.has(item));
  }

  /** The text of a property that stands once, in its place. */
  #replace(name, value) {
    const [first, ...more] = this.card.props.filter((item) => base(item) === name);
    if (!first) this.card.props.push(new Property(name, [], value));
    else { first.params = first.params.filter(([key]) => !["ENCODING", "CHARSET"].includes(key)); first.value = value; }
    return more;
  }

  #rename(name) {
    const [family = "", , , before = "", after = ""] = parts(this.#raw(this.#all("N")[0])), more = this.#replace("FN", escapeText(name));
    this.#drop(more);
    // The family name stays apart where the new name still ends in it; else the last word is taken for it.
    let rest = name;
    const cut = (text, atStart) => { if (!text || !(atStart ? rest.startsWith(`${text} `) : rest.endsWith(` ${text}`) || rest.endsWith(`, ${text}`))) return ""; rest = (atStart ? rest.slice(text.length) : rest.slice(0, -text.length)).replace(/^[\s]+|[\s,]+$/gu, ""); return text; };
    const prefix = cut(before, true), suffix = cut(after, false), words = rest.split(/\s+/u), last = cut(family, false) || (words.length > 1 ? words.at(-1) : "");
    const given = last && rest.endsWith(` ${last}`) ? rest.slice(0, -last.length).trim() : rest;
    this.#replace("N", [last, given, "", prefix, suffix].map(escapeText).join(";"));
  }

  #list(property, kind, set, removed, read) {
    const key = (item) => Engine.valueKey(kind, read(item)), gone = new Set(removed[kind] || []);
    if (gone.size) this.#drop(this.#all(property).filter((item) => gone.has(key(item))));
    for (const { value, label, primary } of set[kind] || []) {
      let item = this.#all(property).find((other) => key(other) === Engine.valueKey(kind, value));
      // An address typed as one text goes whole into the street; the parts of one that is there already stay.
      const written = property === "ADR" ? `;;${escapeText(value)};;;;` : property === "URL" ? String(value).trim().replace(/\s+/gu, "%20") : escapeText(value);
      if (!item) this.card.props.push(item = new Property(property, property === "EMAIL" && !this.version.startsWith("4") ? [["TYPE", "INTERNET"]] : [], written));
      else if (property !== "ADR" && read(item) !== String(value).trim()) { item.value = /^tel:/iu.test(item.value) ? `tel:${String(value).replace(/[^\d+*#-]/gu, "")}` : written; item.params = item.params.filter(([name]) => !["ENCODING", "CHARSET"].includes(name)); }
      if (label && label !== this.#label(item)) this.#setLabel(item, label);
      if (primary) for (const other of this.#all(property)) this.#prefer(other, other === item);
    }
  }

  #setBirthday(value, gone) {
    const items = this.#all("BDAY"), now = this.#birthday(items[0]);
    if (!value) { if (now && gone.includes(now)) this.#drop(items); return; }
    if (value === now) return;
    const [, year, day] = /^(\d{4}|-)-(\d{2}-\d{2})$/u.exec(value) || [];
    if (!day) return;
    const four = this.version.startsWith("4");
    // Before 4.0 there is no date without a year; other programs write this one, and say that it isn't meant.
    this.#drop(this.#replace("BDAY", four ? value.replace(/(\d)-/gu, "$1") : `${year === "-" ? "1604" : year}-${day}`));
    const item = this.#all("BDAY")[0];
    for (const name of ["VALUE", "X-APPLE-OMIT-YEAR"]) item.setParam(name, null);
    if (year === "-" && !four) item.setParam("X-APPLE-OMIT-YEAR", "1604");
  }

  #setTypes(item, list) { item.setParam("TYPE", list.length ? list.map((type) => type.toUpperCase()).join(",") : null); }

  #setLabel(item, label) {
    const [, ...wanted] = LABELS[base(item)].find(([name]) => name === label) || [null], own = this.#own(item);
    this.#setTypes(item, [...types(item).filter((type) => !NAMED.has(type)), ...wanted]);
    if (own) this.card.props = this.card.props.filter((other) => other !== own);
    if (wanted.length || label === "other") return;
    // A label of the person's own stands beside the value, in a group with it.
    if (!group(item)) {
      const used = new Set(this.card.props.map((other) => group(other)));
      let number = 1;
      while (used.has(`ITEM${number}`)) number += 1;
      item.name = `ITEM${number}.${item.name}`;
    }
    this.card.props.splice(this.card.props.indexOf(item) + 1, 0, new Property(`${group(item)}.X-ABLABEL`, [], escapeText(label)));
  }

  #prefer(item, preferred) {
    const kept = types(item).filter((type) => type !== "pref");
    if (this.version.startsWith("4")) { item.setParam("PREF", preferred ? "1" : null); if (kept.length < types(item).length) this.#setTypes(item, kept); }
    else if (preferred !== types(item).includes("pref")) this.#setTypes(item, preferred ? [...kept, "pref"] : kept);
  }

  #setCompanies(rows, gone) {
    const key = (name, title) => Engine.valueKey("organization", name, title), out = this.#companies().filter(({ name, title }) => gone.has(key(name, title)));
    for (const { value, label } of rows) {
      const title = Engine.jobTitle(label), now = this.#companies();
      if (now.some((item) => !out.some((old) => old.org === item.org && old.role === item.role) && key(item.name, item.title) === key(value, title))) continue;
      // The same company with another title keeps what else is known about it (its department).
      const at = out.findIndex((item) => item.org && item.name.toLowerCase() === String(value).trim().toLowerCase()), old = at < 0 ? null : out.splice(at, 1)[0];
      const near = old?.org ? group(old.org) : "";
      if (value && !old) this.card.props.push(new Property("ORG", [], escapeText(value)));
      if (old?.role && title) old.role.value = escapeText(title);
      else if (old?.role) this.#drop([old.role]);
      else if (title) this.card.props.push(new Property(near ? `${near}.TITLE` : "TITLE", [], escapeText(title)));
    }
    this.#drop(out.flatMap(({ org, role }) => [org, role]).filter(Boolean));
  }

  /** Notes that were added are put to the one that is there: most programs show only one. */
  #setNote(rows, gone) {
    this.#drop(this.#all("NOTE").filter((item) => gone.has(this.#text(item))));
    const kept = this.#all("NOTE"), known = new Set(kept.map((item) => this.#text(item))), added = rows.map((row) => row.value).filter((text) => !known.has(String(text).trim()));
    if (!added.length) return;
    if (!kept.length) this.card.props.push(new Property("NOTE", [], escapeText(added.join("\n"))));
    else { kept[0].value = escapeText([this.#text(kept[0]), ...added].join("\n")); kept[0].params = kept[0].params.filter(([name]) => !["ENCODING", "CHARSET"].includes(name)); }
  }
}
