import { ContactsAggregationEngine } from "./ContactsAggregationEngine.js";

/**
 * A Google person (People API) and a contact here. clientData carries the mark of a contact made on this computer,
 * so that one whose answer was lost is found again instead of made twice.
 */
export const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,addresses,birthdays,urls,photos,biographies,clientData,metadata";
export const CLIENT_KEY = "appmage-contact";

const first = (list) => list?.find((item) => item.metadata?.primary) || list?.[0];
const contactSource = (person) => person?.metadata?.sources?.find((source) => source.type === "CONTACT") || null;

const ADDRESS_PARTS = ["streetAddress", "extendedAddress", "poBox", "city", "region", "postalCode", "country"];
const addressText = (item) => String(item.formattedValue || ADDRESS_PARTS.map((part) => item[part]).filter(Boolean).join("\n")).trim();
const two = (number) => String(number).padStart(2, "0");
/** A birthday is kept as YYYY-MM-DD, or --MM-DD without a year. */
const birthdayText = ({ year, month, day } = {}) => (month && day ? `${year ? String(year).padStart(4, "0") : "-"}-${two(month)}-${two(day)}` : "");

export function contactOfPerson(person) {
  if (!person?.resourceName) throw new Error("Google's answer names no contact");
  const phones = (person.phoneNumbers || []).filter((p) => p.value).map((p) => ({ value: p.value, label: p.type || "mobile" }));
  const emails = (person.emailAddresses || []).filter((e) => e.value).map((e) => ({ value: e.value, label: e.type || "work" }));
  return {
    providerContactId: person.resourceName,
    etag: person.etag || null,
    updatedAt: contactSource(person)?.updateTime || null,
    clientId: person.clientData?.find((item) => item.key === CLIENT_KEY)?.value || null,
    name: first(person.names)?.displayName || first(person.names)?.unstructuredName || emails[0]?.value || phones[0]?.value || "Google Contact",
    photoUrl: person.photos?.[0]?.url || null,
    phones,
    emails,
    organizations: (person.organizations || []).map((o) => ({ name: o.name || "", title: o.title || "" })),
    addresses: (person.addresses || []).filter(addressText).map((a) => ({ address: addressText(a), label: a.type || "home" })),
    websites: (person.urls || []).filter((u) => u.value).map((u) => ({ value: u.value, label: u.type || "other" })),
    birthday: birthdayText(person.birthdays?.find((b) => writable(b) && b.date)?.date || person.birthdays?.find((b) => b.date)?.date) || null,
    notes: (person.biographies || []).filter((b) => b.value).map((b) => ({ text: b.value }))
  };
}

/** What each kind of value is called at Google, how one is compared, and how one is written over the entry already there. */
const LISTS = {
  phone: { field: "phoneNumbers", key: (p) => ContactsAggregationEngine.valueKey("phone", p.value), write: (row, old) => ({ ...old, value: row.value, type: row.label || old?.type || "mobile" }) },
  email: { field: "emailAddresses", key: (e) => ContactsAggregationEngine.valueKey("email", e.value), write: (row, old) => ({ ...old, value: row.value, type: row.label || old?.type || "other" }) },
  organization: { field: "organizations", key: (o) => ContactsAggregationEngine.valueKey("organization", o.name, o.title), write: (row, old) => ({ ...old, name: row.value, title: row.label || "" }) },
  // Another address replaces the parts (street, city) with it; Google takes them from the text again.
  postal_address: { field: "addresses", key: (a) => ContactsAggregationEngine.valueKey("postal_address", addressText(a)), write: (row, old) => ({ ...(old || { formattedValue: row.value }), type: row.label || old?.type || "home" }) },
  website: { field: "urls", key: (u) => ContactsAggregationEngine.valueKey("website", u.value), write: (row, old) => ({ ...old, value: row.value, type: row.label || old?.type || "other" }) }
};

const NAME_PARTS = ["honorificPrefix", "givenName", "middleName", "familyName", "honorificSuffix"];
const PHONETIC = { honorificPrefix: "phoneticHonorificPrefix", givenName: "phoneticGivenName", middleName: "phoneticMiddleName", familyName: "phoneticFamilyName", honorificSuffix: "phoneticHonorificSuffix" };
const wordsOf = (text) => String(text || "").split(/[\s,]+/u).filter(Boolean);
const startsWith = (words, part) => part.length <= words.length && part.every((word, at) => words[at] === word);

/**
 * A name typed as one line, put into the parts the account has for it (title, first, middle, last, suffix), so that only the
 * part that was changed changes. Without a clear answer Google takes the line apart itself. How the name is spoken stays,
 * except for a part that is gone.
 */
export function renamed(old, line) {
  const { displayName: shown, displayNameLastFirst: _lastFirst, unstructuredName: free, metadata: _metadata, ...kept } = old || {};
  const spoken = Object.fromEntries(Object.entries(kept).filter(([key]) => key.startsWith("phonetic")));
  const whole = { unstructuredName: line, ...spoken };
  for (const part of NAME_PARTS) if (!wordsOf(kept[part]).length) delete kept[part]; // only a comma or a space: no part of the name
  const before = String(shown || free || "");
  const parts = NAME_PARTS.filter((part) => kept[part] && before.includes(kept[part])).map((part) => ({ part, at: before.indexOf(kept[part]), words: wordsOf(kept[part]) })).sort((a, b) => a.at - b.at);
  if (!parts.length || parts.flatMap(({ words }) => words).join(" ") !== wordsOf(before).join(" ")) return whole;

  let words = wordsOf(line);
  const open = [...parts], front = [], back = [];   // parts that are the same from the front, and from the back
  while (open.length && startsWith(words, open[0].words)) { front.push(open.shift()); words = words.slice(front.at(-1).words.length); }
  while (open.length && startsWith(words.slice(-open.at(-1).words.length), open.at(-1).words)) { back.unshift(open.pop()); words = words.slice(0, -back[0].words.length); }

  // Nothing of it is as before: with a title or a suffix in it there is no telling which word is what.
  if (!front.length && !back.length && parts.some(({ part }) => part.startsWith("honorific"))) return whole;

  const next = { ...kept };
  const set = (part, value) => { if (value) next[part] = value; else { delete next[part]; delete next[PHONETIC[part]]; } };
  if (open.length === 1) set(open[0].part, words.join(" "));
  else if (open.length && words.length === open.flatMap((item) => item.words).length) for (const item of open) set(item.part, words.splice(0, item.words.length).join(" "));
  else if (open.length && words.length <= 1) {
    // Several parts became one word, or none: it is the first name, or after that the last name.
    const one = open.find(({ part }) => part === "givenName") || open.find(({ part }) => part === "familyName") || open[0];
    for (const { part } of open) set(part, part === one.part ? words.join(" ") : "");
  } else if (words.length) {
    // Words were added and nothing was taken away: "Ada" became "Ada Byron", or "Ada King Byron".
    const follows = front.at(-1)?.part, precedes = back[0]?.part;
    if (follows !== "givenName") return whole;
    if (precedes === "familyName" && !kept.middleName) set("middleName", words.join(" "));
    else if (precedes !== "familyName" && !kept.familyName && !kept.middleName) set("familyName", words.join(" "));
    else return whole;
  }
  if (!next.givenName && !next.familyName) return whole;
  return next;
}

/** A profile's own values (that person's Google account) come along but can't be changed through the contact. */
const writable = (item) => !item.metadata?.source?.type || item.metadata.source.type === "CONTACT";
const bare = ({ formattedType: _type, canonicalForm: _form, metadata, ...item }) => ({ ...item, ...(metadata?.sourcePrimary ? { metadata: { sourcePrimary: true } } : {}) });

/**
 * A change made here, put into the person as Google has it now: what was changed on the phone meanwhile stays.
 * @param {object} person the latest person ({} for a new one)
 * @param {{ set: Record<string, {value: string, label?: string, primary?: boolean}[]>, removed: Record<string, string[]> }} change by kind: name, phone, email, organization, note
 * @returns {{ body: object, fields: string[] }} fields is empty when Google has all of it already
 */
export function personWithChange(person, { set = {}, removed = {} }) {
  const body = {}, fields = [];
  const put = (field, value) => { body[field] = value; fields.push(field); };
  const name = set.name?.[0]?.value;
  const named = first((person.names || []).filter(writable));
  const nameKey = (text) => ContactsAggregationEngine.valueKey("name", text);
  if (name && nameKey(name) !== nameKey(first(person.names)?.displayName)) put("names", [renamed(named, name)]);

  for (const [kind, { field, key, write }] of Object.entries(LISTS)) {
    const gone = new Set(removed[kind] || []);
    if (!set[kind]?.length && !gone.size) continue;
    const before = (person[field] || []).filter(writable);
    let items = before.filter((item) => !gone.has(key(item)));
    for (const row of set[kind] || []) {
      const wanted = ContactsAggregationEngine.valueKey(kind, row.value, row.label);
      const at = items.findIndex((item) => key(item) === wanted);
      const item = write(row, at >= 0 ? items[at] : undefined);
      if (at >= 0) items[at] = item; else items.push(item);
      if (row.primary) {
        items = [{ ...item, metadata: { sourcePrimary: true } }, ...items.filter((other) => other !== item).map(({ metadata: _primary, ...other }) => other)];
      }
    }
    const next = items.map(bare);
    if (JSON.stringify(next) !== JSON.stringify(before.map(bare))) put(field, next);
  }

  if (set.birthday?.length || removed.birthday?.length) {
    // A contact has one birthday at Google.
    const old = first((person.birthdays || []).filter(writable))?.date;
    const typed = /^(\d{4}|-)-(\d{2})-(\d{2})$/u.exec(set.birthday?.[0]?.value || "");
    if (typed && typed[0] !== birthdayText(old)) put("birthdays", [{ date: { ...(typed[1] === "-" ? {} : { year: Number(typed[1]) }), month: Number(typed[2]), day: Number(typed[3]) } }]);
    else if (!typed && old && removed.birthday?.includes(birthdayText(old))) put("birthdays", []);
  }

  if (set.note?.length || removed.note?.length) {
    // A contact has one note at Google.
    const note = first((person.biographies || []).filter(writable))?.value || "";
    const kept = note && !(removed.note || []).includes(note.trim()) ? [note] : [];
    const next = [...new Set([...kept, ...(set.note || []).map((row) => row.value)])].join("\n");
    if (next !== note) put("biographies", next ? [{ value: next, contentType: "TEXT_PLAIN" }] : []);
  }
  return { body, fields };
}
