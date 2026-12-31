import { ContactsAggregationEngine } from "./ContactsAggregationEngine.js";

const wordsOf = (name) => String(name || "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
const within = (few, many) => few.length > 0 && few.every((word) => many.includes(word));

/**
 * Contacts that may be the same person twice (Contacts usage.md, "Find duplicates"): the same name, also with its words in another
 * order, or one number or address under names of which one is part of the other ("Ada", "Ada Byron"). Never two the person kept apart.
 * @param {object[]} contacts
 * @param {Map<string, string>} rules aggregation rules between their records
 * @returns {{ reason: "name" | "phone" | "email", contacts: object[] }[]}
 */
export function findDuplicates(contacts, rules) {
  const apart = (a, b) => (a.sources || []).some((one) => (b.sources || []).some((other) => rules.get(ContactsAggregationEngine.getRuleKey(one.rawContactId, other.rawContactId)) === "force_separate"));
  const named = contacts.filter((contact) => contact.isNamed).map((contact) => ({ contact, words: wordsOf(contact.displayName) })).filter(({ words }) => words.length);
  const by = { name: new Map(), phone: new Map(), email: new Map() };
  const put = (reason, key, entry) => { if (key) by[reason].set(key, [...(by[reason].get(key) || []), entry]); };
  for (const entry of named) {
    put("name", [...entry.words].sort().join(" "), entry);
    for (const key of new Set((entry.contact.phones || []).map((phone) => phone.valueNormalized))) put("phone", key, entry);
    for (const key of new Set((entry.contact.emails || []).map((email) => email.valueNormalized))) put("email", key, entry);
  }
  const groups = [], seen = new Set();
  for (const reason of Object.keys(by)) for (const entries of by[reason].values()) {
    // A group holds only contacts that go with every other one in it.
    const open = [...entries];
    while (open.length > 1) {
      const group = [open.shift()];
      for (const entry of [...open]) {
        if (!group.every((other) => !apart(entry.contact, other.contact) && (reason === "name" || within(entry.words, other.words) || within(other.words, entry.words)))) continue;
        group.push(entry); open.splice(open.indexOf(entry), 1);
      }
      const ids = group.map(({ contact }) => contact.id).sort().join(" ");
      if (group.length < 2 || seen.has(ids)) continue;
      seen.add(ids);
      groups.push({ reason, contacts: group.map(({ contact }) => contact) });
    }
  }
  return groups;
}
