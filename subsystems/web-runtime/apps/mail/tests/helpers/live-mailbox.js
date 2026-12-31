// What Mail's live scripts share: a mail server of their own in this guest (IMAP and SMTP on 127.0.0.1), an account on it,
// and Mail on the screen. No mail leaves the computer. The servers' certificates are trusted while a script runs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";
import { fakeImap, rawMail } from "../../../system-ui-server/tests/helpers/fake-imap.js";
import { fakeSmtp } from "../../../system-ui-server/tests/helpers/fake-smtp.js";

const exec = promisify(execFile);
const ME = "live@mail.test";
const ANCHOR = "/etc/ca-certificates/trust-source/anchors/appmage-live-mail.crt";

export async function mailbox() {
  const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Mail", name: "Mail" });
  const rpc = (method, input) => app.rpc(`MailRpc.${method}`, input);
  const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
  const gid = (await lstat(home)).gid;
  const imap = await fakeImap({ folders: { INBOX: "", Sent: "\\Sent", Archive: "\\Archive", Trash: "\\Trash", Junk: "\\Junk", Drafts: "\\Drafts", Bills: "" } });
  app.cleanup(() => imap.close());
  const smtp = await fakeSmtp();
  app.cleanup(() => smtp.close());
  // Trusted only while the script runs, also when it fails; the cleanup checks that the system's list is as before.
  const trusted = async () => (await readFile("/etc/ssl/certs/ca-certificates.crt", "utf8")).replace(/\s/gu, "");
  const bare = (pem) => pem.replace(/\s/gu, "");
  app.cleanup(async () => {
    await rm(ANCHOR, { force: true }); await exec("update-ca-trust");
    const list = await trusted();
    if ([imap.ca, smtp.ca].some((pem) => list.includes(bare(String(pem))))) throw new Error("A certificate of the test servers is still trusted on this computer");
  });
  await writeFile(ANCHOR, `${imap.ca}\n${smtp.ca}`);
  await exec("update-ca-trust");
  /** Puts a mail into a folder of the server; its Message-ID is <id@example.test>. */
  const arrive = (id, subject, { folder = "INBOX", ...more } = {}) => imap.put(folder, rawMail({ id, subject, to: ME, ...more }));
  const before = (await app.rpc("AccountRpc.listAccounts")) || [];
  assert.ok(![before.accounts || before].flat().some((a) => a.providerId === "imap-smtp"), "This computer has a mail account; this script runs only where there is none");
  const added = await app.rpc("AccountRpc.addAccount", { providerId: "imap-smtp", label: "Live Mail", username: ME, services: { mail: { enabled: true } },
    credentials: { email: ME, password: imap.password, imapHost: "localhost", imapPort: imap.port, imapSsl: true, smtpHost: "localhost", smtpPort: smtp.port } });
  const accountId = added.accountId || added.id || added.account?.id;
  assert.ok(accountId, "The account was not added");
  // Mails stay on this computer when their account is removed (docs/usage.md, M12), so they are deleted too.
  const kept = async () => {
    const all = [];
    for (const virtualFolder of ["all-inboxes", "archive", "sent", "drafts", "spam", "trash", "snoozed"]) all.push(...await rpc("getMessages", { virtualFolder, limit: 200 }));
    return all.filter((m) => m.accountId === accountId).map((m) => m.id);
  };
  app.cleanup(async () => {
    await box.removeAccount();
    const ids = [...new Set(await kept())];
    if (ids.length) await rpc("batchDeleteMessages", { messageIds: ids, permanent: true });
    if ((await kept()).length) throw new Error("Mails of the test account are still in Mail");
  });

  const box = {
    app, rpc, imap, smtp, arrive, accountId, home, gid, uid: Number(app.uid), me: ME,
    /** Only the script's own account: what its server was never told is lost with it. Nothing to do when it is gone already. */
    removeAccount: async () => {
      const now = (await app.rpc("AccountRpc.listAccounts")) || [];
      if (![now.accounts || now].flat().some((a) => a.id === accountId)) return;
      const { unsent } = await app.rpc("AccountRpc.accountRemoval", { accountId });
      await app.rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
    },
    /** The mail with this subject in a view of the store, or null. */
    find: async (subject, virtualFolder = "all-inboxes") => (await rpc("getMessages", { virtualFolder, limit: 100 })).find((m) => m.accountId === accountId && m.subject === subject) || null,
    there: (subject, view) => app.until(() => box.find(subject, view), `"${subject}" is not in ${view || "the inbox"}`),
    gone: (subject, view) => app.until(async () => !(await box.find(subject, view)), `"${subject}" is still in ${view || "the inbox"}`),
    /** The mails of a folder on the server, by subject. */
    onServer: (folder) => imap.folders.get(folder).mails.map((m) => /^Subject: (.*)$/mu.exec(m.raw)?.[1]?.trim()),
    serverHas: (folder, subject) => app.until(() => box.onServer(folder).includes(subject), `"${subject}" is not in ${folder} on the server`),
    folderId: async (name) => (await rpc("getInboxes")).accounts.find((a) => a.accountId === accountId).folders.find((f) => f.name === name).id,
    sync: () => rpc("syncNow", { accountId }),
    row: (id) => `.mail-item-card[data-id=${JSON.stringify(id)}]`,
    /** Shows a folder of the sidebar, as a click there does. */
    goTo: (folder) => app.person([{ action: "click", selector: `.nav-item[data-folder="${folder}"][data-account="all"]` }]),
    openRow: (id) => app.person([{ action: "wait", selector: box.row(id), state: "visible" }, { action: "click", selector: box.row(id) }, { action: "wait", selector: `.message-card[data-id=${JSON.stringify(id)}]`, state: "visible" }]),
    composerClosed: () => app.person([{ action: "wait", selector: "#composer-editor", state: "absent" }]),
    open: async () => { await app.openFromLauncher(); await app.person([{ action: "wait", selector: "#messages-scroll-area", state: "visible", timeout: 30_000 }]); },
  };
  return box;
}

/** What a mail that the server took says: its text, whatever way it was packed. */
export function textOf(raw) {
  const parts = String(raw).split(/\r\n\r\n/u).map((part) => part.split(/\r\n--/u)[0]);
  return [raw, ...parts.map((part) => /^[A-Za-z0-9+/=\s]+$/u.test(part) ? Buffer.from(part, "base64").toString() : part.replace(/=\r\n/gu, "").replace(/=([0-9A-F]{2})/gu, (_, hex) => String.fromCharCode(parseInt(hex, 16))))].join("\n");
}
