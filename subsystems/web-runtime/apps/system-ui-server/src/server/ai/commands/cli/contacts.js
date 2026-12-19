// `contacts`: the person's unified contacts (ContactsRpc), one definition for os-cfg and the
// Assistant's `os` tool (CliGroup.js). `contacts message` reaches a person by name: it reads their
// card, routes and chats, then sends by chat or email (os-cfg runs the same steps).
import { z } from "zod";
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";
import { unescapeShellPath } from "../../tools/paths.js";
import { peopleNamedTiers, pickChannel, sendOperation } from "../packs/reach.js";

const contactId = { contactId: "The contact's id (contacts search)" };
const accountId = { accountId: "One connected account (default: all)" };

export const CONTACTS_CLI = defineCliGroup({
  namespace: "contacts",
  rpcClass: "ContactsRpc",
  description: "People: names, phones, emails, organisations",
  docs: "agent.data",
  reference: "summary",
  samples: { query: "priya", contactId: "c17", displayName: "Priya Raman", to: "Priya", text: "The review moved to 3 pm." },
  commands: {
    list: { description: "List aggregated contacts (search, favorites, a list)", risk: "read",
      options: [{ flag: "-s, --search <query>", description: "Search filter" }, { flag: "--starred", description: "Filter favorites only" }, { flag: "--list <listId>", description: "Filter by custom list ID" }],
      rpc: "listContacts", params: (a) => defined({ search: a.search, starred: a.starred, listId: a.list }) },
    search: { description: "Find people in your contacts", risk: "read", quick: true, intents: ["phone number of", "email address of", "who is"], args: ["query"],
      options: [{ flag: "--limit <n>", description: "Maximum results", default: "10", type: "number" }], examples: [{ cmd: "contacts search priya" }],
      rpc: "searchContacts", params: (a) => ({ query: a.query, limit: num(a.limit) ?? 10 }) },
    get: { description: "One contact in full", risk: "read", args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts get c17" }], rpc: "getContact", params: (a) => ({ contactId: a.contactId }) },
    favorites: { description: "Starred contacts", risk: "read", rpc: "listContacts", params: () => ({ starred: true }) },
    routes: { description: "Ways to reach a contact (call, chat, mail)", risk: "read", args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts routes c17" }],
      rpc: "getRoutes", params: (a) => ({ contactId: a.contactId }) },
    create: { allowance: asksAgain("may be saved to an online account that other people see"),
      description: "Add a contact", risk: "local-write", effect: { effect: "change", target: () => "contacts:new" },
      intents: ["save this number", "add a contact"],
      examples: [{ args: { displayName: "Priya Raman", phone: "+91 98400 12345", email: "priya@example.org" } }],
      args: ["displayName"],
      options: [{ flag: "-p, --phone <number>", description: "Primary phone number" }, { flag: "-e, --email <address>", description: "Primary email address" },
        { flag: "-o, --org <name>", description: "Organization or company" }, { flag: "-n, --note <text>", description: "Personal notes" }],
      rpc: "createContact",
      params: (a) => ({
        displayName: a.displayName,
        phones: a.phone ? [{ value: a.phone, label: "mobile" }] : [],
        emails: a.email ? [{ value: a.email, label: "personal" }] : [],
        organizations: a.org ? [{ name: a.org }] : [],
        notes: a.note ? [{ text: a.note }] : [],
      }),
    },
    delete: { description: "Delete a contact", risk: "destructive", effect: { effect: "destructive", target: (a) => (a?.contactId ? `contacts:${a.contactId}` : null) },
      args: ["contactId"], argDescriptions: contactId, examples: [{ cmd: "contacts delete c17" }], rpc: "deleteContact", params: (a) => ({ contactId: a.contactId }) },
    sources: { description: "Contact sources (Local, Google, CardDAV, ...) and their sync state", risk: "read", rpc: "listSources", params: () => ({}) },
    sync: { allowance: asksAgain("exchanges data with an online account"), description: "Sync contacts now, from every connected account or one", risk: "local-write", args: ["[accountId]"], argDescriptions: accountId,
      rpc: "syncNow", params: (a) => defined({ accountId: a.accountId }) },
    resync: { allowance: asksAgain("exchanges data with an online account"), description: "Rebuild local contact caches from the providers (never deletes remote contacts)", risk: "local-write", args: ["[accountId]"], argDescriptions: accountId,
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
        const tiers = /^c[\w-]{2,}$/u.test(a.to) && !/\s/u.test(a.to)
          ? [[await ctx.readRpc("ContactsRpc.getContact", { contactId: a.to }).catch(() => null)].filter(Boolean)].filter((t) => t.length)
          : peopleNamedTiers(a.to, await ctx.readRpc("ContactsRpc.searchContacts", { query: a.to, limit: 10 }));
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
        return sendOperation(pick.plan, { contact: pick.contact, text: a.text, subject: a.subject, attachments: files });
      },
    },
  },
});
