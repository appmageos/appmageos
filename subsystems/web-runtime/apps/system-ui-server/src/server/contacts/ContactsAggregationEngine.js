import crypto from "crypto";
import { normalizePhoneIdentity, regionFromLocale } from "./PhoneIdentity.js";

export class ContactsAggregationEngine {
  static normalizePhone(rawPhone) {
    return normalizePhoneIdentity(rawPhone, regionFromLocale(process.env.LANG)).canonical;
  }

  static normalizeEmail(rawEmail) {
    if (!rawEmail) return "";
    return String(rawEmail).trim().toLowerCase();
  }

  static getRuleKey(rawA, rawB) {
    return [rawA, rawB].sort().join("::");
  }

  /** What tells one value of a list apart from another; also how a value the person took out is remembered. */
  static valueKey(kind, value, label = "") {
    const text = String(value ?? "").trim();
    if (kind === "phone") return ContactsAggregationEngine.normalizePhone(text);
    if (kind === "email") return ContactsAggregationEngine.normalizeEmail(text);
    if (kind === "organization") return `${text.toLowerCase()}\n${ContactsAggregationEngine.jobTitle(label).toLowerCase()}`;
    if (kind === "name") return text.replace(/[\s,]+/gu, " ");
    if (kind === "postal_address") return text.replace(/[\s,]+/gu, " ").toLowerCase();
    if (kind === "website") return text.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "").replace(/^[^/]*/u, host => host.toLowerCase());
    return text;
  }

  /** The kinds of which a contact can have several values, or where a value can be taken out. */
  static LISTED = Object.freeze(["phone", "email", "organization", "note", "postal_address", "website", "birthday"]);

  /** A contact's fields (an account's version, or what a person typed) as the values that are stored, one row each. */
  static rowsOf(contact, { emailLabel = "work" } = {}) {
    const rows = [];
    const text = value => String(value ?? "").trim();
    const put = (kind, list, read, labelOf) => {
      let ordinal = 0;
      for (const entry of list || []) {
        const valueText = text(typeof entry === "string" ? entry : read(entry));
        const label = typeof entry === "string" ? labelOf({}) : labelOf(entry);
        if (!valueText && !(kind === "organization" && label)) continue;
        rows.push({ kind, label, valueText, ordinal, isPrimary: ordinal === 0 && kind !== "note" ? 1 : 0,
          valueNormalized: ["phone", "email"].includes(kind) ? ContactsAggregationEngine.valueKey(kind, valueText) : ["name", "organization"].includes(kind) ? valueText.toLowerCase() : null });
        ordinal += 1;
      }
    };
    const one = value => (text(value) ? [text(value)] : []);
    put("name", one(contact.displayName ?? contact.name), null, () => "display");
    put("photo", one(contact.photoUrl || contact.avatarUrl || contact.photoBlobId), null, () => "avatar");
    put("phone", contact.phones, p => p.value, p => p.label || "mobile");
    put("email", contact.emails, e => e.value, e => e.label || emailLabel);
    put("organization", contact.organizations, o => o.name, o => o.title || "");
    put("note", contact.notes, n => n.text, () => "note");
    put("postal_address", contact.addresses, a => a.address, a => a.label || "home");
    put("website", contact.websites, w => w.value, w => w.label || "other");
    put("birthday", one(contact.birthday), null, () => "birthday");
    return rows;
  }

  /** Earlier versions stored "Member" or "work" for a company without a job title. */
  static jobTitle(label) {
    const title = String(label || "").trim();
    return /^(?:member|work)$/iu.test(title) ? "" : title;
  }

  static itemKey(item) {
    return (["phone", "email"].includes(item.kind) && item.valueNormalized) || ContactsAggregationEngine.valueKey(item.kind, item.valueText, item.label);
  }

  /**
   * rawId -> Set("kind\nvalue") the person took out of that synced record (UnifiedContactsService.updateContact).
   * The account still has the value, so it comes back with every sync; it is neither shown nor used to join records.
   */
  static suppressedByRaw(storage) {
    const own = new Map();
    for (const item of storage.contactData.values()) {
      if (item.kind !== "suppressed") continue;
      if (!own.has(item.rawContactId)) own.set(item.rawContactId, new Set());
      own.get(item.rawContactId).add(`${item.label}\n${item.label === "organization" ? item.valueText.replace(/\n(?:member|work)$/u, "\n") : item.valueText}`);
    }
    const out = new Map();
    if (!own.size) return out;
    for (const [key, rule] of storage.aggregationRules) {
      if (rule !== "force_link") continue;
      const [a, b] = key.split("::");
      for (const [local, other] of [[a, b], [b, a]]) {
        // Another local record holds what the person typed; only synced records have values to take out.
        if (!own.has(local) || storage.rawContacts.get(other)?.sourceId === "source_local") continue;
        if (!out.has(other)) out.set(other, new Set());
        for (const value of own.get(local)) out.get(other).add(value);
      }
    }
    return out;
  }

  /** The kinds of values this record gives first ("first:name+photo", a rule of the record with itself): a person chose it in a merge. */
  static leads(storage, rawId) {
    const rule = storage.aggregationRules.get(ContactsAggregationEngine.getRuleKey(rawId, rawId)) || "";
    return new Set(rule.startsWith("first:") ? rule.slice(6).split("+") : []);
  }

  static setLeads(storage, rawId, kinds) {
    const key = ContactsAggregationEngine.getRuleKey(rawId, rawId);
    if (kinds.size) storage.aggregationRules.set(key, `first:${[...kinds].join("+")}`);
    else storage.aggregationRules.delete(key);
  }

  /** None of these records gives these kinds first any more (all kinds when none is named). */
  static releaseLeads(storage, rawIds, kinds = null) {
    for (const rawId of rawIds) {
      const leads = ContactsAggregationEngine.leads(storage, rawId);
      if (leads.size) ContactsAggregationEngine.setLeads(storage, rawId, new Set(kinds ? [...leads].filter(kind => !kinds.includes(kind)) : []));
    }
  }

  /**
   * All values of records that are one person, in the order in which they count: of each kind first those of the record
   * a person chose, then those kept on this computer, then the others; equals stay in the order they came.
   */
  static inOrder(raws, dataByRawId, storage) {
    const rank = raw => (storage.sources.get(raw.sourceId)?.providerType === "local" ? 0 : 1);
    const leads = new Map(raws.map(raw => [raw.id, ContactsAggregationEngine.leads(storage, raw.id)]));
    const first = ({ raw, item }) => (leads.get(raw.id).has(item.kind) ? 0 : 1);
    return [...raws].sort((a, b) => rank(a) - rank(b)).flatMap(raw => (dataByRawId.get(raw.id) || []).map(item => ({ raw, item })))
      .sort((a, b) => first(a) - first(b));
  }

  /** The chosen contact's own values stay the first ones of the contact it becomes: its name, picture, organization and the rest. */
  static chooseLeads(storage, chosen, others) {
    const dataByRawId = new Map(chosen.map(id => [id, []]));
    for (const item of storage.contactData.values()) if (item.kind !== "suppressed" && item.valueText) dataByRawId.get(item.rawContactId)?.push(item);
    const kinds = new Map(chosen.map(id => [id, new Set()])), seen = new Set();
    for (const { raw, item } of ContactsAggregationEngine.inOrder(chosen.map(id => storage.rawContacts.get(id)).filter(Boolean), dataByRawId, storage)) {
      if (seen.has(item.kind)) continue;
      seen.add(item.kind);
      kinds.get(raw.id).add(item.kind);
    }
    ContactsAggregationEngine.releaseLeads(storage, [...chosen, ...others]);
    for (const [id, own] of kinds) ContactsAggregationEngine.setLeads(storage, id, own);
  }

  /** This record, and no other of the contact, gives this kind first: it holds the value a person typed first. */
  static passLead(storage, rawIds, kind, holder) {
    ContactsAggregationEngine.releaseLeads(storage, rawIds, [kind]);
    ContactsAggregationEngine.setLeads(storage, holder, ContactsAggregationEngine.leads(storage, holder).add(kind));
  }

  /**
   * Once, for contacts joined by a version before 0.4, which put the last of several records of this computer first: of every
   * kind the value that came first stays the first one, until the person changes it. Later the order here is the right one.
   */
  static keepShown(storage) {
    const done = ContactsAggregationEngine.getRuleKey("joined", "joined");
    if (storage.aggregationRules.has(done)) return;
    const suppressed = ContactsAggregationEngine.suppressedByRaw(storage);
    const items = new Map();
    for (const item of storage.contactData.values()) {
      if (item.kind === "suppressed" || !item.valueText || suppressed.get(item.rawContactId)?.has(`${item.kind}\n${ContactsAggregationEngine.itemKey(item)}`)) continue;
      if (!items.has(item.rawContactId)) items.set(item.rawContactId, []);
      items.get(item.rawContactId).push(item);
    }
    const place = new Map([...storage.rawContacts.keys()].map((id, at) => [id, at]));
    for (const [contactId, members] of storage.members) {
      const contact = storage.contacts.get(contactId);
      const local = [...members].filter(id => storage.sources.get(storage.rawContacts.get(id)?.sourceId)?.providerType === "local").sort((a, b) => place.get(b) - place.get(a));
      if (!contact || local.length < 2) continue;
      const stored = { name: contact.displayName, photo: contact.photoBlobId };
      for (const kind of new Set(local.flatMap(id => (items.get(id) || []).map(item => item.kind)))) {
        if ([...members].some(id => ContactsAggregationEngine.leads(storage, id).has(kind))) continue;
        const having = local.filter(id => items.get(id)?.some(item => item.kind === kind));
        const from = having.find(id => items.get(id).some(item => item.kind === kind && item.valueText === stored[kind])) || having[0];
        ContactsAggregationEngine.passLead(storage, members, kind, from);
      }
    }
    storage.aggregationRules.set(done, "order-kept");   // last: after an error in the middle the next start does the rest
  }

  static reaggregate(storage, { preferredContactId = null } = {}) {
    const rawContacts = Array.from(storage.rawContacts.values()).filter(r => !r.deletedAt);
    const dataByRawId = new Map(); // rawId -> data items array

    const suppressed = ContactsAggregationEngine.suppressedByRaw(storage);
    for (const d of storage.contactData.values()) {
      if (d.kind === "suppressed" || suppressed.get(d.rawContactId)?.has(`${d.kind}\n${ContactsAggregationEngine.itemKey(d)}`)) continue;
      if (!dataByRawId.has(d.rawContactId)) dataByRawId.set(d.rawContactId, []);
      dataByRawId.get(d.rawContactId).push(d);
    }

    // Build matching graphs:
    // phone -> [rawId, rawId]
    // email -> [rawId, rawId]
    const phoneMap = new Map();
    const emailMap = new Map();

    for (const raw of rawContacts) {
      const items = dataByRawId.get(raw.id) || [];
      for (const item of items) {
        if (item.kind === "phone" && item.valueNormalized) {
          if (!phoneMap.has(item.valueNormalized)) phoneMap.set(item.valueNormalized, []);
          phoneMap.get(item.valueNormalized).push(raw.id);
        }
        if (item.kind === "email" && item.valueNormalized) {
          if (!emailMap.has(item.valueNormalized)) emailMap.set(item.valueNormalized, []);
          emailMap.get(item.valueNormalized).push(raw.id);
        }
      }
    }

    // Disjoint Set Union (DSU) for grouping
    const parent = new Map();
    const find = (i) => {
      if (!parent.has(i)) parent.set(i, i);
      if (parent.get(i) === i) return i;
      const root = find(parent.get(i));
      parent.set(i, root);
      return root;
    };
    const names = new Map(); // root -> Set("source\nname")
    // Only entries a person keeps themselves tell two people apart: a messenger's and Google's collected "other contacts" have whatever name was seen.
    const kept = raw => storage.sources.get(raw.sourceId)?.providerType !== "whatsapp" && !String(raw.providerContactId).startsWith("otherContacts/");
    for (const raw of rawContacts) if (kept(raw)) names.set(raw.id, new Set((dataByRawId.get(raw.id) || []).filter(d => d.kind === "name" && d.valueText).map(d => `${raw.sourceId}\n${d.valueText.trim().toLowerCase()}`)));
    const union = (i, j) => {
      const rootI = find(i);
      const rootJ = find(j);
      if (rootI === rootJ) return;
      parent.set(rootI, rootJ);
      names.set(rootJ, new Set([...(names.get(rootI) || []), ...(names.get(rootJ) || [])]));
    };
    // Two entries of one account with different names are two people who share a number or address (a family, an office),
    // also when a third record is what connects them. A person can still merge them.
    const differentPeople = (i, j) => {
      const [a, b] = [names.get(find(i)), names.get(find(j))];
      if (find(i) === find(j) || !a?.size || !b?.size) return false;
      const source = entry => entry.slice(0, entry.indexOf("\n"));
      return [...a].some(entry => !b.has(entry) && [...b].some(other => source(other) === source(entry)));
    };

    // Check manual force_separate rules before merging
    const isForceSeparated = (a, b) => {
      const key = ContactsAggregationEngine.getRuleKey(a, b);
      return storage.aggregationRules.get(key) === "force_separate";
    };

    // 1. Apply manual force_link rules
    for (const [key, rule] of storage.aggregationRules) {
      if (rule === "force_link") {
        const [rawA, rawB] = key.split("::");
        if (storage.rawContacts.has(rawA) && storage.rawContacts.has(rawB)) {
          union(rawA, rawB);
        }
      }
    }

    // 2. Automatic matches by phone and email: those with the same name first, so that a record joins its own person
    const nameOf = id => (dataByRawId.get(id) || []).find(d => d.kind === "name")?.valueText?.trim().toLowerCase() || "";
    for (const sameName of [true, false]) {
      for (const rawIds of [...phoneMap.values(), ...emailMap.values()]) {
        for (let i = 0; i < rawIds.length; i++) {
          for (let j = i + 1; j < rawIds.length; j++) {
            if (sameName && nameOf(rawIds[i]) !== nameOf(rawIds[j])) continue;
            if (!isForceSeparated(rawIds[i], rawIds[j]) && !differentPeople(rawIds[i], rawIds[j])) union(rawIds[i], rawIds[j]);
          }
        }
      }
    }

    // Group raw contact IDs by their DSU root
    const clusters = new Map(); // rootId -> [rawId, rawId]
    for (const raw of rawContacts) {
      const root = find(raw.id);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(raw);
    }

    // Build rawContactId -> existingContactId map
    const existingRawToContact = new Map();
    for (const [cId, memberSet] of storage.members) {
      for (const rId of memberSet) {
        existingRawToContact.set(rId, cId);
      }
    }

    const newContacts = new Map();
    const newMembers = new Map();

    for (const [, clusterRaws] of clusters) {
      // Find stable contact ID if already exists
      let contactId = preferredContactId && storage.contacts.has(preferredContactId)
        && clusterRaws.some(raw => existingRawToContact.get(raw.id) === preferredContactId)
        ? preferredContactId : null;
      for (const raw of clusterRaws) {
        if (contactId) break;
        const oldCId = existingRawToContact.get(raw.id);
        // Records that were one contact and aren't any more: only one of them keeps its id.
        if (oldCId && storage.contacts.has(oldCId) && !newContacts.has(oldCId)) {
          contactId = oldCId;
          break;
        }
      }

      if (!contactId) {
        contactId = `cnt_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
      }

      const rawIds = clusterRaws.map(r => r.id);
      newMembers.set(contactId, new Set(rawIds));

      // Resolve aggregate fields across cluster
      const aggregate = ContactsAggregationEngine.resolveAggregateFields(contactId, clusterRaws, dataByRawId, storage);
      newContacts.set(contactId, aggregate);
    }

    storage.contacts = newContacts;
    storage.members = newMembers;
    storage.save();
  }

  static resolveAggregateFields(contactId, clusterRaws, dataByRawId, storage) {
    const existing = storage.contacts.get(contactId);
    const isLocal = raw => Number(storage.sources.get(raw.sourceId)?.providerType === "local");

    // Collect all data items across members
    let name = null;
    let photoBlobId = null;
    const phones = [];
    const emails = [];
    const organizations = [];
    const notes = [];
    const addresses = [];
    const websites = [];
    let birthday = null;
    const customFields = [];

    const seenPhones = new Set();
    const seenEmails = new Set();
    const seenTexts = new Set();

    for (const { raw, item } of ContactsAggregationEngine.inOrder(clusterRaws, dataByRawId, storage)) {
      const source = storage.sources.get(raw.sourceId);
      if (item.kind === "name" && item.valueText) {
        name ??= item.valueText;
      } else if (item.kind === "photo" && item.valueText && !photoBlobId) {
        photoBlobId = item.valueText;
      } else if (item.kind === "phone" && item.valueText) {
        const norm = item.valueNormalized || ContactsAggregationEngine.normalizePhone(item.valueText);
        if (!seenPhones.has(norm)) {
          seenPhones.add(norm);
          phones.push({
            id: item.id,
            rawContactId: raw.id,
            sourceId: raw.sourceId,
            sourceName: source?.displayName || "Unknown",
            label: item.label || "mobile",
            value: item.valueText,
            valueNormalized: norm,
            isPrimary: item.isPrimary === 1
          });
        }
      } else if (item.kind === "email" && item.valueText) {
        const norm = item.valueNormalized || ContactsAggregationEngine.normalizeEmail(item.valueText);
        if (!seenEmails.has(norm)) {
          seenEmails.add(norm);
          emails.push({
            id: item.id,
            rawContactId: raw.id,
            sourceId: raw.sourceId,
            sourceName: source?.displayName || "Unknown",
            label: item.label || "personal",
            value: item.valueText,
            valueNormalized: norm,
            isPrimary: item.isPrimary === 1
          });
        }
      } else if (item.kind === "organization" && item.valueText) {
        const key = ContactsAggregationEngine.itemKey(item);
        if (seenTexts.has(`organization\n${key}`)) continue;
        seenTexts.add(`organization\n${key}`);
        organizations.push({
          id: item.id,
          name: item.valueText,
          title: ContactsAggregationEngine.jobTitle(item.label),
          sourceName: source?.displayName || "Unknown"
        });
      } else if (item.kind === "note" && item.valueText) {
        const key = ContactsAggregationEngine.itemKey(item);
        if (seenTexts.has(`note\n${key}`)) continue;
        seenTexts.add(`note\n${key}`);
        notes.push({
          id: item.id,
          text: item.valueText,
          sourceName: source?.displayName || "Local"
        });
      } else if (["postal_address", "website"].includes(item.kind) && item.valueText) {
        const key = `${item.kind}\n${ContactsAggregationEngine.itemKey(item)}`;
        if (seenTexts.has(key)) continue;
        seenTexts.add(key);
        const entry = { id: item.id, label: item.label || "other", sourceName: source?.displayName || "Unknown" };
        if (item.kind === "website") websites.push({ ...entry, value: item.valueText });
        else addresses.push({ ...entry, address: item.valueText });
      } else if (item.kind === "birthday") {
        birthday ??= item.valueText;
      } else {
        customFields.push({
          id: item.id,
          kind: item.kind,
          label: item.label,
          value: item.valueText,
          sourceName: source?.displayName || "Unknown"
        });
      }
    }

    // Those of the record a person chose first, then the main number and address, whichever record they come from.
    const chosen = kind => new Set(clusterRaws.filter(raw => ContactsAggregationEngine.leads(storage, raw.id).has(kind)).map(raw => raw.id));
    for (const [list, first] of [[phones, chosen("phone")], [emails, chosen("email")]]) {
      list.sort((a, b) => Number(first.has(b.rawContactId)) - Number(first.has(a.rawContactId)) || Number(b.isPrimary) - Number(a.isPrimary));
    }

    const rawName = name || organizations[0]?.name;
    const isNamed = Boolean(rawName);
    const displayName = rawName || emails[0]?.value || phones[0]?.value || "Unnamed Contact";
    const sortName = displayName.toLowerCase();
    const sortKey = ContactsAggregationEngine.computeSortKey(displayName);

    return {
      id: contactId,
      displayName,
      sortName,
      sortKey,
      isNamed,
      photoBlobId: photoBlobId || null,
      avatarUrl: photoBlobId || null,
      photoUrl: photoBlobId || null,
      starred: existing?.starred ?? 0,
      favoriteRank: existing?.favoriteRank ?? 0,
      status: "active",
      phones,
      emails,
      organizations,
      notes,
      addresses,
      websites,
      birthday,
      customFields,
      sourcesCount: clusterRaws.length,
      sources: [...clusterRaws].sort((a, b) => isLocal(b) - isLocal(a)).map(r => {
        const src = storage.sources.get(r.sourceId);
        return {
          rawContactId: r.id,
          sourceId: r.sourceId,
          sourceName: src?.displayName || "Unknown",
          providerType: src?.providerType || "local",
          providerContactId: r.providerContactId,
          name: (dataByRawId.get(r.id) || []).find(d => d.kind === "name")?.valueText || null
        };
      }),
      lastInteractionAt: existing?.lastInteractionAt || null,
      interactionCount: existing?.interactionCount || 0,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  static computeSortKey(displayName) {
    if (!displayName) return "1_\uffff";
    const clean = displayName.trim();
    if (!clean) return "1_\uffff";
    const firstChar = clean[0];
    const isLetter = /^\p{L}/u.test(firstChar);
    if (isLetter) {
      return `0_${clean.toLowerCase()}`;
    }
    // Numbers, phones (+123...), and symbols sort at the end under '#' section like Android
    return `1_${clean.toLowerCase()}`;
  }
}
