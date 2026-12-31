// Contacts as a .vcf file, the way other address books write and read them (Contacts usage.md, "Contacts in a file").
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as othersFirst } from "node:timers/promises";
import { ContactsAggregationEngine as Engine } from "./ContactsAggregationEngine.js";
import { usingPlaces } from "../helpers/open-places.js";
import { CONTACT_PHOTO_URL } from "./ContactPhotos.js";
import { VcardDocument } from "../accounts/contacts/vcardDocument.js";

export const MOST_BYTES = 64 * 1024 * 1024;
export const MOST_CARDS = 20_000;
const PICTURE = /^data:image\/(jpeg|png|webp);base64,(.+)$/su;
const wrong = (code, message) => Object.assign(new Error(message), { code });

/** UTF-8, UTF-16 with its mark, or what old phones wrote. */
function textOf(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

/** Lets everything else of the session go on when this work has held it up for a moment. */
function pauses() {
  let since = performance.now();
  return async () => { if (performance.now() - since > 12) { await othersFirst(); since = performance.now(); } };
}

/** The text of each card; one that never ends is there too, cut off. Stops when there are more than a file may have. */
async function cardsIn(text) {
  const cards = [], pause = pauses();
  let card = null, count = 0;
  for (const [, line] of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) {
    if ((count += 1) % 256 === 0) await pause();
    if (cards.length > MOST_CARDS) return cards;
    if (/^BEGIN:VCARD\s*$/iu.test(line)) { if (card) cards.push(card.join("\r\n")); card = []; }
    card?.push(line);
    if (card && /^END:VCARD\s*$/iu.test(line)) { cards.push(card.join("\r\n")); card = null; }
  }
  if (card) cards.push(card.join("\r\n"));
  return cards;
}

/** Whether there is such a day; a card can say 30 February. */
const aDay = (text) => { const [, year, month, day] = /^(\d{4}|-)-(\d{2})-(\d{2})$/u.exec(text) || [], date = new Date(Date.UTC(year === "-" ? 2000 : Number(year), Number(month) - 1, Number(day))); return Boolean(day) && date.getUTCDate() === Number(day) && date.getUTCMonth() === Number(month) - 1; };

/** A card's contact as createContact takes it; null for a list of contacts, and for what can't be read or says nothing. */
function contactOf(text) {
  if (VcardDocument.unreadable(text)) return null;
  let read;
  try { read = VcardDocument.parse(text)?.toContact("", null); } catch { return null; }
  if (!read) return null;
  const { name, phones, emails, organizations, notes, addresses, websites, birthday, photoUrl } = read;
  if (name === "?" && !phones.some((item) => item.value) && !emails.some((item) => item.value)) return null;
  return { displayName: name, phones, emails, organizations, notes, addresses, websites, ...(birthday && aDay(birthday) ? { birthday } : {}), ...(PICTURE.test(photoUrl || "") ? { photo: photoUrl } : {}) };
}

/** @returns {Promise<{ contacts: object[], unread: number }>} */
export async function readVcardFile(file) {
  const bytes = await usingPlaces(async (places) => {
    const { handle } = await places.file(file).catch((error) => { throw ["EISDIR", "NOT_A_REGULAR_FILE"].includes(error.code) ? wrong("NOT_A_VCARD", "This is not a file") : error; });
    if ((await handle.stat()).size > MOST_BYTES) throw wrong("VCARD_TOO_LARGE", "The file is too large");
    return handle.readFile();
  });
  const cards = await cardsIn(textOf(bytes));
  if (!cards.length) throw wrong("NOT_A_VCARD", "There are no contacts in this file");
  if (cards.length > MOST_CARDS) throw wrong("VCARD_TOO_LARGE", "There are too many contacts in this file");
  const contacts = [], pause = pauses();
  for (const text of cards) {
    const contact = contactOf(text);
    if (contact) { contacts.push(contact); VALUES.set(contact, valuesOf(contact)); }
    await pause();
  }
  return { contacts, unread: cards.length - contacts.length };
}

const nameKey = (name) => Engine.valueKey("name", name).normalize("NFKC").toLowerCase();
/** What was worked out while the file was read: it is compared twice, the second time without a pause. */
const VALUES = new WeakMap();
const valuesOf = (contact) => VALUES.get(contact) || [...new Set(Engine.rowsOf({ ...contact, photoUrl: null, photoBlobId: null }).filter((row) => row.kind !== "name").map((row) => `${row.kind}\n${Engine.itemKey(row)}`))];

/**
 * The contacts of a file that aren't known yet. Known is one with the same name that has everything the card says, so nothing new is lost.
 * @param {object[]} contacts
 * @param {{ contact: object, names: string[] }[]} known names: also those of the entries joined in it, which it doesn't show
 */
export function newContacts(contacts, known) {
  const byName = new Map(); // name -> value -> the entries that have it
  const add = (contact, names = []) => {
    const values = valuesOf(contact), has = new Set(values);
    for (const key of new Set([contact.displayName, ...names].map(nameKey))) {
      if (!byName.has(key)) byName.set(key, new Map());
      const holders = byName.get(key);
      for (const value of values) if (holders.has(value)) holders.get(value).push(has); else holders.set(value, [has]);
    }
  };
  /** Only the entries with its rarest value are looked at: a file can have thousands of cards of one name. */
  const isKnown = (contact) => {
    const holders = byName.get(nameKey(contact.displayName)), values = valuesOf(contact);
    if (!holders || !values.length) return Boolean(holders);
    const fewest = values.map((value) => holders.get(value) || []).reduce((least, entries) => (entries.length < least.length ? entries : least));
    return fewest.some((has) => values.every((value) => has.has(value)));
  };
  for (const { contact, names } of known) add(contact, names);
  return contacts.filter((contact) => { if (isKnown(contact)) return false; add(contact); return true; });
}

/** The text of a file with these contacts, with the pictures that are kept on this computer. */
export async function writeVcards(contacts, photosDir) {
  const cards = [];
  for (const contact of contacts) {
    const document = VcardDocument.create(contact.id), set = {};
    for (const { kind, valueText, label } of Engine.rowsOf(contact)) if (kind !== "photo") (set[kind] ||= []).push({ value: valueText, label });
    document.apply({ set });
    let picture = contact.photoUrl || "";
    if (picture.startsWith(CONTACT_PHOTO_URL)) {
      const name = path.basename(picture), bytes = await readFile(path.join(photosDir, name)).catch(() => null);
      picture = bytes ? `data:image/${path.extname(name).slice(1).replace("jpg", "jpeg")};base64,${bytes.toString("base64")}` : "";
    }
    const [, kind, encoded] = PICTURE.exec(picture) || [];
    if (encoded) document.setPhoto(kind, encoded);
    cards.push(document.toString());
  }
  return cards.join("");
}
