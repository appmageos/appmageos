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

  static reaggregate(storage, { preferredContactId = null } = {}) {
    const rawContacts = Array.from(storage.rawContacts.values()).filter(r => !r.deletedAt);
    const dataByRawId = new Map(); // rawId -> data items array

    for (const d of storage.contactData.values()) {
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
    const union = (i, j) => {
      const rootI = find(i);
      const rootJ = find(j);
      if (rootI !== rootJ) parent.set(rootI, rootJ);
    };

    // Check manual force_separate rules before merging
    const isForceSeparated = (a, b) => {
      const key = ContactsAggregationEngine.getRuleKey(a, b);
      return storage.aggregationRules.get(key) === "force_separate";
    };

    // 1. Apply strong automatic matches
    for (const [, rawIds] of phoneMap) {
      for (let i = 0; i < rawIds.length; i++) {
        for (let j = i + 1; j < rawIds.length; j++) {
          if (!isForceSeparated(rawIds[i], rawIds[j])) {
            union(rawIds[i], rawIds[j]);
          }
        }
      }
    }

    for (const [, rawIds] of emailMap) {
      for (let i = 0; i < rawIds.length; i++) {
        for (let j = i + 1; j < rawIds.length; j++) {
          if (!isForceSeparated(rawIds[i], rawIds[j])) {
            union(rawIds[i], rawIds[j]);
          }
        }
      }
    }

    // 2. Apply manual force_link rules
    for (const [key, rule] of storage.aggregationRules) {
      if (rule === "force_link") {
        const [rawA, rawB] = key.split("::");
        if (storage.rawContacts.has(rawA) && storage.rawContacts.has(rawB)) {
          union(rawA, rawB);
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
        if (oldCId && storage.contacts.has(oldCId)) {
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

    // Collect all data items across members
    let localName = null;
    let fallbackName = null;
    let photoBlobId = null;
    const phones = [];
    const emails = [];
    const organizations = [];
    const notes = [];
    const addresses = [];
    const customFields = [];

    // Sort cluster raws so local sources have highest precedence
    const sortedRaws = [...clusterRaws].sort((a, b) => {
      const sA = storage.sources.get(a.sourceId);
      const sB = storage.sources.get(b.sourceId);
      if (sA?.providerType === "local") return -1;
      if (sB?.providerType === "local") return 1;
      return 0;
    });

    const seenPhones = new Set();
    const seenEmails = new Set();

    for (const raw of sortedRaws) {
      const source = storage.sources.get(raw.sourceId);
      const items = dataByRawId.get(raw.id) || [];

      for (const item of items) {
        if (item.kind === "name" && item.valueText) {
          if (source?.providerType === "local" && !localName) {
            localName = item.valueText;
          } else if (!fallbackName) {
            fallbackName = item.valueText;
          }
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
          organizations.push({
            id: item.id,
            name: item.valueText,
            title: item.label || "Member",
            sourceName: source?.displayName || "Unknown"
          });
        } else if (item.kind === "note" && item.valueText) {
          notes.push({
            id: item.id,
            text: item.valueText,
            sourceName: source?.displayName || "Local"
          });
        } else if (item.kind === "postal_address" && item.valueText) {
          addresses.push({
            id: item.id,
            address: item.valueText,
            label: item.label || "home",
            sourceName: source?.displayName || "Unknown"
          });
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
    }

    const rawName = localName || fallbackName || organizations[0]?.name;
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
      customFields,
      sourcesCount: sortedRaws.length,
      sources: sortedRaws.map(r => {
        const src = storage.sources.get(r.sourceId);
        return {
          rawContactId: r.id,
          sourceId: r.sourceId,
          sourceName: src?.displayName || "Unknown",
          providerType: src?.providerType || "local",
          providerContactId: r.providerContactId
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
