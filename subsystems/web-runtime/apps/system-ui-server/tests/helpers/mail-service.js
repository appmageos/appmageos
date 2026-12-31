// The real mail service with its real storage in a temporary folder, sending through the test's own mail server.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import UnifiedMailService from "../../src/server/services/UnifiedMailService.js";
import { MailStorage } from "../../src/server/mail/MailStorage.js";
import ImapSmtpProvider from "../../src/server/accounts/providers/ImapSmtpProvider.js";
import { accountProviderRegistry } from "../../src/server/accounts/AccountProviderRegistry.js";

export async function mailHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mail-p7-"));
  const open = [];
  const home = {
    dir, events: [], notices: [],
    account: { id: "acc_1", label: "Me", providerId: "smtp-test", username: "me@example.test", services: { mail: { enabled: true } } }, creds: null,
    useSmtp(smtp) {
      accountProviderRegistry.registerProvider(class extends ImapSmtpProvider { static id = "smtp-test"; constructor() { super({ ca: smtp.ca }); } });
      home.creds = { email: "me@example.test", password: "pass", smtpHost: "localhost", smtpPort: smtp.port };
    },
    /** The account reads a fake IMAP server (helpers/fake-imap.js) or a fake Gmail (helpers/fake-gmail.js). */
    useImap(imap) {
      accountProviderRegistry.registerProvider(class extends ImapSmtpProvider { static id = "imap-test"; constructor() { super({ ca: imap.ca }); } });
      home.account.providerId = "imap-test";
      home.creds = { email: "me@example.test", password: "pass", imapHost: "localhost", imapPort: imap.port, imapSsl: true, smtpHost: "localhost", smtpPort: 1 };
    },
    useGmail(gmail) {
      accountProviderRegistry.registerProvider(gmail.Provider);
      home.account.providerId = "gmail-test";
      home.creds = { accessToken: "good", refreshToken: "r", email: "me@example.test" };
    },
    /** The account reads a mailbox at Microsoft (helpers/fake-outlook.js). */
    useOutlook(outlook) {
      accountProviderRegistry.registerProvider(outlook.Provider);
      home.account.providerId = "outlook-test";
      home.creds = outlook.credentials();
    },
    /** A session start: a new service on the same folder. */
    async start() {
      const accounts = { listAccounts: () => home.accounts || (home.account ? [home.account] : []), getAccount: (id) => accounts.listAccounts().find((a) => a.id === id) || null, accountState: (id) => accounts.getAccount(id) ? "here" : home.listUnread ? "unknown" : "removed", getCredentials: async (id) => home.credsOf?.[id] || home.creds, storeCredentials: async (_id, renewed) => { if (home.creds) home.creds = { ...home.creds, ...renewed }; } };
      const service = new UnifiedMailService({
        io: { emit: (event, payload) => home.events.push([event, payload]) },
        getService: async (name) => name === "UserAccountService" ? accounts : name === "OSNotificationService" ? { addNotification: async (n) => home.notices.push(n) } : null
      });
      service.storage = new MailStorage({ baseDir: dir });
      await service.storage.init();
      await service.outbox?.recover?.();
      service.userAccountService = accounts;
      open.push(service);
      return service;
    },
    sent: (service) => service.storage.listMessages({ virtualFolder: "sent" }),
    /** What the inbox shows, newest first. */
    inbox: (service) => service.getMessages({ virtualFolder: "all-inboxes" }),
    drafts: (service) => service.getMessages({ virtualFolder: "drafts" }),
    async close() { for (const s of open) { await s._sync?.stop(); await s.storage.close().catch(() => {}); } await rm(dir, { recursive: true, force: true }); }
  };
  return home;
}

export async function withMail(run) {
  const home = await mailHome();
  try { await run(home); } finally { await home.close(); }
}
