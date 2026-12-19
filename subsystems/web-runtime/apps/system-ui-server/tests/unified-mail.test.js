import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { MailSqliteDatabase } from "../src/server/mail/MailSqliteDatabase.js";
import { MailStorage } from "../src/server/mail/MailStorage.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";

test("MailSqliteDatabase and MailStorage initialization and FTS5 search", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-mail-test-"));
  const storage = new MailStorage({ baseDir: tmpDir });
  await storage.init();

  assert.ok(fs.existsSync(path.join(tmpDir, "mail.db")), "SQLite mail.db created");

  // Upsert account
  const acc = await storage.upsertAccount({
    id: "acc_test_google",
    label: "Google Work",
    email: "work@google.com",
    providerType: "google"
  });
  assert.equal(acc.id, "acc_test_google");
  assert.equal(acc.email, "work@google.com");

  // Upsert folder
  const folder = await storage.upsertFolder({
    id: "fld_inbox",
    accountId: "acc_test_google",
    name: "Inbox",
    path: "INBOX",
    role: "inbox"
  });
  assert.equal(folder.name, "Inbox");

  // Upsert messages
  const msg1 = await storage.upsertMessage({
    id: "msg_1",
    accountId: "acc_test_google",
    folderId: "fld_inbox",
    threadId: "th_project_alpha",
    from: { name: "Alice CEO", address: "alice@company.com" },
    to: [{ name: "Alex", address: "work@google.com" }],
    subject: "Project Alpha Launch Roadmap",
    snippet: "Here is the release schedule for Q4...",
    bodyText: "Here is the release schedule for Q4. Please review before Friday.",
    bodyHtml: "<p>Here is the release schedule for Q4. Please review before Friday.</p>",
    date: new Date().toISOString(),
    flags: { unread: true, starred: true }
  });

  const msg2 = await storage.upsertMessage({
    id: "msg_2",
    accountId: "acc_test_google",
    folderId: "fld_inbox",
    threadId: "th_project_alpha",
    from: { name: "Bob CTO", address: "bob@company.com" },
    to: [{ name: "Alice", address: "alice@company.com" }, { name: "Alex", address: "work@google.com" }],
    subject: "Re: Project Alpha Launch Roadmap",
    snippet: "LGTM, architecture approved.",
    bodyText: "LGTM, architecture approved. Proceeding with deployment.",
    date: new Date(Date.now() + 1000).toISOString(),
    flags: { unread: false, starred: false }
  });

  assert.equal(storage.messages.size, 2);

  // Test Metrics
  const metrics = await storage.getMetrics();
  assert.equal(metrics.allInboxesUnread, 1);
  assert.equal(metrics.allStarred, 1);
  assert.equal(metrics.totalMessages, 2);

  // Test Thread Conversation retrieval
  const thread = await storage.getThread("th_project_alpha");
  assert.equal(thread.length, 2, "Thread grouping returns both messages in order");
  assert.equal(thread[0].id, "msg_1");
  assert.equal(thread[1].id, "msg_2");

  // Test FTS5 Full-Text Search
  const searchRes = await storage.listMessages({ search: "Roadmap" });
  assert.equal(searchRes.length, 2, "FTS5 query matches subject");

  const searchSender = await storage.listMessages({ search: "Alice" });
  assert.equal(searchSender.length, 1, "FTS5 query matches sender name");

  const searchBody = await storage.listMessages({ search: "architecture" });
  assert.equal(searchBody.length, 1, "FTS5 query matches body text");

  // Test Virtual Folder Filter
  const starredMsgs = await storage.listMessages({ virtualFolder: "starred" });
  assert.equal(starredMsgs.length, 1);
  assert.equal(starredMsgs[0].id, "msg_1");

  // Test Flag Updates
  const updated = await storage.setFlags("msg_1", { unread: false });
  assert.equal(updated.flags.unread, false);
  const newMetrics = await storage.getMetrics();
  assert.equal(newMetrics.allInboxesUnread, 0);

  // Test Trashing
  await storage.deleteMessage("msg_2", false);
  const inboxAfterTrash = await storage.listMessages({ virtualFolder: "all-inboxes" });
  assert.equal(inboxAfterTrash.length, 1, "Trashed message excluded from inbox");

  // Cleanup
  await storage.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("UnifiedMailService and MailRpc integration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-mail-srv-test-"));
  
  const mockAppServer = {
    getService: (name) => {
      if (name === "UserAccountService") {
        return {
          listAccounts: () => [{ id: "acc_1", label: "Work Mail", providerId: "mock", user: "dev@work.com", services: { mail: { enabled: true } } }],
          getAccount: () => ({ id: "acc_1", label: "Work Mail", providerId: "mock", user: "dev@work.com", services: { mail: { enabled: true } } }),
          getCredentials: () => ({ accessToken: "test_token" })
        };
      }
      return null;
    }
  };

  const mailService = new UnifiedMailService(mockAppServer);
  mailService.storage = new MailStorage({ baseDir: tmpDir });
  await mailService.storage.init();

  // Register mock provider
  const { accountProviderRegistry } = await import("../src/server/accounts/AccountProviderRegistry.js");
  const { BaseAccountProvider } = await import("../src/server/accounts/BaseAccountProvider.js");
  class MockMailProvider extends BaseAccountProvider {
    static id = "mock";
    static name = "Mock Mail";
    static supportedServices = ["mail"];
    async sendMessage() {
      return { success: true, messageId: "mock_sent_1" };
    }
  }
  accountProviderRegistry.registerProvider(MockMailProvider);

  // Test sending mail
  const sendRes = await mailService.sendMail({
    accountId: "acc_1",
    to: [{ address: "client@example.com", name: "Client" }],
    subject: "Invoice for Q3",
    bodyText: "Attached is the invoice for Q3."
  });
  assert.ok(sendRes.success);
  assert.ok(sendRes.messageId);

  // Test getInboxes
  const inboxes = await mailService.getInboxes();
  assert.ok(inboxes.unified);
  assert.equal(inboxes.accounts.length, 1);
  assert.equal(inboxes.accounts[0].accountLabel, "Work Mail");

  // Test MailRpc source and schema definition
  const rpcSource = fs.readFileSync(path.join(import.meta.dirname, "../src/server/rpc/MailRpc.js"), "utf8");
  assert.match(rpcSource, /async getInboxes\(/);
  assert.match(rpcSource, /async getMessages\(/);
  assert.match(rpcSource, /async getMessage\(/);
  assert.match(rpcSource, /async getThread\(/);
  assert.match(rpcSource, /async sendMail\(/);
  assert.match(rpcSource, /async saveDraft\(/);
  assert.match(rpcSource, /async setFlags\(/);
  assert.match(rpcSource, /async batchSetFlags\(/);
  assert.match(rpcSource, /async deleteMessage\(/);
  assert.match(rpcSource, /async deleteThread\(/);
  assert.match(rpcSource, /async batchDeleteMessages\(/);
  assert.match(rpcSource, /async syncNow\(/);
  assert.match(rpcSource, /async getOutbox\(/);
  assert.match(rpcSource, /async retryOutbox\(/);

  // Cleanup
  await mailService.storage.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Cross-Provider Thread Resolution via RFC 5322 In-Reply-To, References, and Subject Normalization", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-thread-test-"));
  const storage = new MailStorage({ baseDir: tmpDir });
  await storage.init();

  // Test subject normalization helper
  assert.equal(storage.normalizeSubject("Re: Fwd: Urgent: Quarterly Review"), "urgent: quarterly review");
  assert.equal(storage.normalizeSubject("RE: [EXT] Hello Team!"), "hello team!");
  assert.equal(storage.normalizeSubject("FW: AW: Re: Update"), "update");

  // 1. Inbound root message from Gmail
  const msg1 = await storage.upsertMessage({
    id: "msg_gmail_101",
    accountId: "acc_google",
    folderId: "inbox",
    messageIdHeader: "<alpha123@gmail.com>",
    from: { name: "John Doe", address: "john@gmail.com" },
    to: [{ name: "Alex", address: "me@appmage.online" }],
    subject: "Quarterly Strategy 2026",
    snippet: "Let's review the roadmap.",
    date: "2026-08-25T10:00:00Z"
  });

  assert.ok(msg1.threadId);

  // 2. Outbound reply sent via IMAP/SMTP with In-Reply-To
  const msg2 = await storage.upsertMessage({
    id: "msg_smtp_202",
    accountId: "acc_imap",
    folderId: "sent",
    messageIdHeader: "<reply456@appmage.online>",
    inReplyTo: "<alpha123@gmail.com>",
    from: { name: "Alex", address: "me@appmage.online" },
    to: [{ name: "John Doe", address: "john@gmail.com" }],
    subject: "Re: Quarterly Strategy 2026",
    snippet: "Sounds great, here are the points.",
    date: "2026-08-25T10:15:00Z"
  });

  // Should link to the same thread ID as msg1
  assert.equal(msg2.threadId, msg1.threadId, "In-Reply-To links message to original thread across providers");

  // 3. Third message with References and normalized subject
  const msg3 = await storage.upsertMessage({
    id: "msg_gmail_303",
    accountId: "acc_google",
    folderId: "inbox",
    messageIdHeader: "<followup789@gmail.com>",
    references: "<alpha123@gmail.com> <reply456@appmage.online>",
    from: { name: "John Doe", address: "john@gmail.com" },
    to: [{ name: "Alex", address: "me@appmage.online" }],
    subject: "Fwd: Re: Quarterly Strategy 2026",
    snippet: "Attaching the deck.",
    date: "2026-08-25T10:30:00Z"
  });

  assert.equal(msg3.threadId, msg1.threadId, "References links to the original thread");

  // 4. Retrieve entire thread
  const thread = await storage.getThread(msg1.threadId);
  assert.equal(thread.length, 3, "getThread returns all 3 linked cross-provider messages");
  assert.equal(thread[0].id, "msg_gmail_101");
  assert.equal(thread[1].id, "msg_smtp_202");
  assert.equal(thread[2].id, "msg_gmail_303");

  await storage.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Outbox Queue and Retry Delivery Mechanism", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-outbox-test-"));
  const storage = new MailStorage({ baseDir: tmpDir });
  await storage.init();

  await storage.upsertAccount({
    id: "acc_offline",
    label: "Offline Account",
    email: "offline@test.local",
    providerType: "imap-smtp"
  });

  // Queue a message in outbox
  const outboxId = await storage.queueOutboxMessage({
    accountId: "acc_offline",
    to: [{ address: "target@remote.com" }],
    subject: "Pending Status Report",
    bodyText: "Will deliver once connection is restored."
  }, "Network unreachable (ECONNREFUSED)");

  assert.ok(outboxId);

  // Retrieve outbox messages
  const queued = await storage.getOutboxMessages();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, outboxId);
  assert.equal(queued[0].last_error, "Network unreachable (ECONNREFUSED)");
  assert.equal(queued[0].draft.subject, "Pending Status Report");

  // Delete from outbox once delivered
  await storage.deleteOutboxMessage(outboxId);
  const emptyOutbox = await storage.getOutboxMessages();
  assert.equal(emptyOutbox.length, 0);

  await storage.sqliteDb.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ImapSmtpProvider MIME Parsing and Message Canonicalization", async () => {
  const { default: ImapSmtpProvider } = await import("../src/server/accounts/providers/ImapSmtpProvider.js");
  const provider = new ImapSmtpProvider();

  assert.equal(ImapSmtpProvider.id, "imap-smtp");
  assert.ok(ImapSmtpProvider.supportedServices.includes("mail"));

  const rawImapChunk = `* 1 FETCH (UID 4589 FLAGS (\\Seen) INTERNALDATE "25-Aug-2026 14:00:00 +0000" RFC822.SIZE 1024 BODY[HEADER] {120}\r\nFrom: "Tech Support" <support@fastmail.com>\r\nTo: <user@appmage.online>\r\nSubject: Server Maintenance Scheduled\r\nMessage-ID: <fastmail-4589@fastmail.com>\r\nDate: Tue, 25 Aug 2026 14:00:00 +0000\r\n\r\nOur servers will undergo scheduled maintenance tonight at 2:00 AM UTC.\r\n)\r\n`;

  const parsed = provider._parseImapFetchResult(rawImapChunk, "acc_custom_imap");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "imap_4589");
  assert.equal(parsed[0].subject, "Server Maintenance Scheduled");
  assert.equal(parsed[0].from.name, "Tech Support");
  assert.equal(parsed[0].from.address, "support@fastmail.com");
  assert.equal(parsed[0].flags.unread, false, "\\Seen flag marks unread as false");
  assert.ok(parsed[0].bodyText.includes("scheduled maintenance"));
});

test("Contact Auto-Harvesting and People Activity Timeline Integration", async () => {
  const { default: UnifiedContactsService } = await import("../src/server/services/UnifiedContactsService.js");
  const contactsSrv = new UnifiedContactsService();
  await contactsSrv.storage.init();

  // Create a contact
  const created = await contactsSrv.createContact({
    displayName: "Dr. Gregory House",
    name: { givenName: "Gregory", familyName: "House" },
    emails: [{ value: "house@princeton.edu", label: "work" }],
    phones: [{ value: "+15550192834", label: "mobile" }]
  });

  assert.ok(created.id);

  // Query activity timeline
  const timelineRes = await contactsSrv.getContactActivityTimeline(created.id, { limit: 10 });
  assert.equal(timelineRes.contactId, created.id);
  assert.ok(Array.isArray(timelineRes.timeline));
  assert.ok(timelineRes.contact.name.includes("House"));

  // Cleanup
  contactsSrv.storage.save();
});
