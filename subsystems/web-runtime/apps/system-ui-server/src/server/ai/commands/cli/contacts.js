// `contacts`: the person's unified contacts (ContactsRpc), one definition for os-cfg and the
// Assistant's `os` tool (CliGroup.js). `contacts message` reaches a person by name: it reads their
// card, routes and chats, then sends by chat or email (os-cfg runs the same steps).
import { z } from "zod";
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";
import { unescapeShellPath } from "../../tools/paths.js";
import { isNamed, peopleNamedTiers, pickChannel, sendOperation } from "../packs/reach.js";

const contactId = { contactId: "The contact's id (contacts search)" };
const SOURCE_CHOICE = "keep-here or delete-here (many gone in the account); restore, keep-there or delete-there (many deleted here)";
const accountId = { accountId: "One connected account (default: all)" };

export const CONTACTS_CLI = defineCliGroup({
  namespace: "contacts",
  rpcClass: "ContactsRpc",
  description: "People: names, phones, emails, organisations",
  docs: "agent.data",
  reference: "summary",
  samples: { query: "priya", contactId: "c17", otherId: "c18", choice: "retry", sourceId: "source_acc_google_1", answer: "keep-here", displayName: "Priya Raman", to: "Priya", text: "The review moved to 3 pm." },
  commands: {
    list: { description: "List aggregated contacts (search, favorites, a list)", risk: "read",
      options: [{ flag: "-s, --search <query>", description: "Search filter" }, { flag: "--starred", description: "Filter favorites only" }, { flag: "--list <listId>", description: "Filter by custom list ID" }],
      rpc: "listContacts", params: (a) => defined({ search: a.search, starred: a.starred, listId: a.list }) },
    search: { description: "Find people in your contacts", risk: "read", quick: true, intents: ["what's their phone number", "phone number of", "email address of", "who is"], args: ["query"],
      options: [{ flag: "--limit <n>", description: "Maximum results", default: "10", type: "number" }], examples: [{ cmd: "contacts search priya" }],
      rpc: "searchContacts", params: (a) => ({ query: a.query, limit: num(a.limit) ?? 10 }) },
    get: { description: "One contact in full", risk: "read", args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts get c17" }], rpc: "getContact", params: (a) => ({ contactId: a.contactId }) },
    favorites: { description: "Starred contacts", risk: "read", rpc: "listContacts", params: () => ({ starred: true }) },
    routes: { description: "Ways to reach a contact (call, chat, mail)", risk: "read", args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts routes c17" }],
      rpc: "getRoutes", params: (a) => ({ contactId: a.contactId }) },
    create: { allowance: asksAgain("may be saved to an online account that other people see"),
      description: "Add a contact; savedIn in the answer says where it went", risk: "local-write", effect: { effect: "change", target: () => "contacts:new" },
      intents: ["save this number", "add a contact"],
      examples: [{ args: { displayName: "Priya Raman", phone: "+91 98400 12345", email: "priya@example.org" } }],
      args: ["displayName"],
      options: [{ flag: "-p, --phone <number>", description: "Primary phone number" }, { flag: "-e, --email <address>", description: "Primary email address" },
        { flag: "-o, --org <name>", description: "Organization or company" }, { flag: "-n, --note <text>", description: "Personal notes" },
        { flag: "--address <text>", description: "Home address, as on an envelope" }, { flag: "--website <address>", description: "Website" }, { flag: "--birthday <date>", description: "YYYY-MM-DD, or --MM-DD without the year" },
        { flag: "--save-to <sourceId>", description: "Where to save it: source_local for only this computer, or an account's source (contacts sources, writable). Default: the one account that takes contacts, else this computer" }],
      rpc: "createContact",
      params: (a) => ({
        ...(a.saveTo ? { sourceId: a.saveTo } : {}),
        displayName: a.displayName,
        phones: a.phone ? [{ value: a.phone, label: "mobile" }] : [],
        emails: a.email ? [{ value: a.email, label: "personal" }] : [],
        organizations: a.org ? [{ name: a.org }] : [],
        notes: a.note ? [{ text: a.note }] : [],
        ...defined({ addresses: a.address && [{ address: a.address, label: "home" }], websites: a.website && [{ value: a.website }], birthday: a.birthday }),
      }),
    },
    "read-file": { description: "What importing a .vcf file would add; nothing changes", risk: "read", args: [{ name: "file", path: "read" }], argDescriptions: { file: "The .vcf (vCard) file" },
      examples: [{ cmd: "contacts read-file ~/Downloads/contacts.vcf" }], rpc: "readVcardFile", params: (a) => ({ filePath: a.file }) },
    import: { allowance: asksAgain("may save many contacts to an online account"), description: "Add the contacts of a .vcf file that aren't here yet; savedIn says where they went", risk: "local-write", intents: ["import contacts from a file"],
      effect: { effect: "change", target: () => "contacts:new" }, args: [{ name: "file", path: "read" }], argDescriptions: { file: "The .vcf (vCard) file" },
      options: [{ flag: "--save-to <sourceId>", description: "Where to save them, as for contacts create" }],
      examples: [{ cmd: "contacts import ~/Downloads/contacts.vcf" }], rpc: "importVcardFile", params: (a) => defined({ filePath: a.file, sourceId: a.saveTo }) },
    export: { allowance: asksAgain("writes people's details to a file"), description: "Save all contacts, or those of a list, to a .vcf file", risk: "local-write", intents: ["export my contacts to a file"],
      effect: { effect: "change", target: (a) => `file:${a?.file || ""}` }, args: [{ name: "file", path: "write" }], argDescriptions: { file: "The .vcf file to write" },
      options: [{ flag: "--list <listId>", description: "Only the people of this list" }, { flag: "--replace", description: "Replace a file with this name" }],
      examples: [{ cmd: "contacts export ~/Documents/contacts.vcf" }], rpc: "exportVcardFile", params: (a) => defined({ filePath: a.file, listId: a.list, replace: a.replace }) },
    delete: { description: "Delete a contact", risk: "destructive", effect: { effect: "destructive", target: (a) => (a?.contactId ? `contacts:${a.contactId}` : null) },
      args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts delete c17" }], rpc: "deleteContact", params: (a) => ({ contactId: a.contactId }) },
    decide: { description: "Answer for a contact its account refused to change or no longer has (see its change field)", risk: "destructive",
      effect: { effect: "destructive", target: (a) => (a?.contactId ? `contacts:${a.contactId}` : null) },
      args: ["contactId", "choice"], argDescriptions: { ...contactId, choice: "retry (send again), keep (only on this computer), restore (put back into the account) or delete (here too)" },
      examples: [{ cmd: "contacts decide c17 retry" }], rpc: "decideChange", params: (a) => ({ contactId: a.contactId, choice: a.choice }) },
    "decide-source": { description: "Answer an account's question about many contacts at once (questions in contacts sources)", risk: "destructive",
      effect: { effect: "destructive", target: (a) => (a?.sourceId ? `contacts:${a.sourceId}` : null) },
      args: ["sourceId", "answer"], argDescriptions: { sourceId: "The source's id (contacts sources)", answer: SOURCE_CHOICE },
      examples: [{ cmd: "contacts decide-source source_acc_google_1 keep-here" }], rpc: "decideSource", params: (a) => ({ sourceId: a.sourceId, choice: a.answer }) },
    duplicates: { description: "Contacts that may be the same person twice, with the reason; join them only after the person agreed", risk: "read", intents: ["find duplicate contacts", "which contacts are there twice"], rpc: "findDuplicates", params: () => ({}) },
    "keep-apart": { allowance: asksAgain("the person's own answer about these two contacts"), description: "Remember that two contacts are different people, as the person said", risk: "local-write",
      args: ["contactId", "otherId"], argDescriptions: { ...contactId, otherId: "The other contact's id" }, rpc: "keepApart", params: (a) => ({ contactIds: [a.contactId, a.otherId] }) },
    sources: { description: "Contact sources (Local, Google, CardDAV, ...) and their sync state", risk: "read", rpc: "listSources", params: () => ({}) },
    sync: { allowance: asksAgain("exchanges data with an online account"), description: "Sync contacts now, from every connected account or one", risk: "outward", args: ["[accountId]"], argDescriptions: accountId,
      rpc: "syncNow", params: (a) => defined({ accountId: a.accountId }) },
    resync: { allowance: asksAgain("exchanges data with an online account"), description: "Read every contact of the accounts anew (deletes nothing in them)", risk: "local-write", args: ["[accountId]"], argDescriptions: accountId,
      rpc: "resyncFromStart", params: (a) => defined({ accountId: a.accountId }) },
    // 2026-12-09 showcase s05: "tell Priya" needs no conversation id: the person is found in
    // Contacts and the way to reach them is chosen here (asks before it sends).
    message: {
      description: "Message a person by name: their open chat, else email, else a new chat (asks first)", risk: "outward", effect: "outward",
      intents: ["tell priya", "let her know", "let him know", "message priya", "send priya a message", "email priya", "drop him a line", "tell my accountant", "text her that"],
      examples: [{ args: { to: "Priya", text: "The design review moved to tomorrow at 3 pm." } }, { args: { to: "Meera Iyer", text: "November's invoices are attached.", subject: "Invoices", attachments: ["~/Documents/Invoices/2026-11-02 Tealbrook Fibre.pdf"] } }],
      // s07 on the default VM 2026-12-11: the files a person asks to send go with the email ("I didn't attach the PDFs" before).
      args: z.object({ to: z.string().min(1).describe("a name, email, number or contactId"), text: z.string().min(1), via: z.enum(["auto", "chat", "email"]).default("auto"), subject: z.string().optional(),
        attachments: z.array(z.string().min(1)).max(20).optional().describe("files to attach (paths in your home); sent by email") }),
      positional: ["to", "text"],
      paths: { attachments: "read" },
      to: async (a, ctx) => {
        // "carla" looks like an id too: what no contact has as its id is a name.
        const byId = /^c[\w-]{2,}$/u.test(a.to) ? await ctx.readRpc("ContactsRpc.getContact", { contactId: a.to }).catch(() => null) : null;
        const tiers = byId ? [[byId]] : peopleNamedTiers(a.to, await ctx.readRpc("ContactsRpc.searchContacts", { query: a.to, limit: 10 }));
        const found = tiers[0] || [];
        if (!found.length) return { result: { ok: false, code: "NOT_FOUND", error: `No contact named "${a.to}". Ask who they mean, or for their email or number.` } };
        const files = (a.attachments || []).map(unescapeShellPath);
        if (files.length && a.via === "chat") return { result: { ok: false, code: "ATTACHMENTS_BY_EMAIL", error: "Files go by email: send it with via email, or send the message without them." } };
        const [sources, mail] = await Promise.all([ctx.readRpc("ChatRpc.getSources", {}).catch(() => []), ctx.readRpc("MailRpc.getInboxes", {}).catch(() => ({}))]);
        const planFor = async (contact) => {
          const [routes, conversations] = await Promise.all([ctx.readRpc("ContactsRpc.getRoutes", { contactId: contact.id }).catch(() => []),
            ctx.readRpc("ChatRpc.getConversations", { contactId: contact.id, isArchived: false }).catch(() => [])]);
          return { contact, plan: pickChannel({ contact, routes, conversations, sources, mailAccounts: mail?.accounts || [], via: files.length ? "email" : a.via }) };
        };
        const plans = [];
        for (const contact of found.slice(0, 4)) plans.push(await planFor(contact));
        const reachable = plans.filter((p) => p.plan.channel);
        // The same person twice (two cards not merged yet) is one person: the card that reaches them.
        const names = new Set(plans.map((p) => p.contact.displayName?.toLowerCase()));
        if (reachable.length > 1 || (!reachable.length && plans.length > 1 && names.size > 1)) {
          return { result: { ok: false, code: "AMBIGUOUS", error: `More than one contact is called "${a.to}": ask which one.`, choices: plans.map((p) => ({ contactId: p.contact.id, name: p.contact.displayName, org: p.contact.organizations?.[0]?.name || null })) } };
        }
        const pick = reachable[0] || plans[0];
        if (!pick.plan.channel) {
          // s07 on default (2026-12-11): the closest name could not take the email; a less close one that can is
          // offered (never sent to without asking): "Amirah has no email; Meera Vantoor (Accountant) has one"
          const others = [];
          for (const contact of tiers.slice(1).flat().slice(0, 4)) {
            const other = await planFor(contact);
            if (other.plan.channel) others.push({ contactId: contact.id, name: contact.displayName, org: contact.organizations?.[0]?.name || null, title: contact.organizations?.[0]?.title || null });
          }
          return { result: { ok: false, code: "NO_ROUTE", error: pick.plan.error, contact: pick.contact.displayName, has: pick.plan.has,
            ...(others.length ? { canReach: others, next: `Ask whether they meant ${others.map((o) => o.name).join(" or ")}, who can take it; send to the one they name (by contactId).` } : {}) } };
        }
        // A guess is never sent to, not even with the person's "always allow": they hear who it is first.
        if (!byId && !isNamed(a.to, pick.contact)) {
          const { id, displayName: name, phones = [], emails = [] } = pick.contact, by = pick.plan.channel === "email" ? "email" : "chat";
          const address = pick.plan.address || pick.plan.phone || phones[0]?.value || emails[0]?.value || null;
          return { result: { ok: false, code: "CONFIRM_PERSON", error: `No contact is called "${a.to}". The closest is ${name}${address ? ` (${address})` : ""}. Nothing was sent.`,
            closest: { contactId: id, name, address, by }, next: `Ask whether they mean ${name}${address ? `, ${address}` : ""}, in full. Only after their yes, send with to: "${id}".` } };
        }
        return sendOperation(pick.plan, { contact: pick.contact, text: a.text, subject: a.subject, attachments: files });
      },
    },
  },
});
