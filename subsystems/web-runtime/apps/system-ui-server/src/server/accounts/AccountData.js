import { incompleteAnswer } from "../helpers/sync-loss-guard.js";

/**
 * Every part of the OS that keeps something of an online account, and what becomes of it when a person removes the account
 * (project/docs/architecture/specs/sync-never-deletes-by-mistake.md, "When an account is removed"). A database with an
 * `account_id` whose folder is not named here fails tests/account-data-removed.test.js.
 *
 * - `folder`: where its database code is, below src/server
 * - `forget(service, accountId)`: removes what is here, on this computer only: nothing is sent to the account. It may be called
 *   again, and it throws when something is left; the next start then goes on.
 * - `unsent(service, accountId)`: how many changes made here the account doesn't have yet. They are lost with `forget`.
 * - `keeps`: what stays, and why.
 */
export const ACCOUNT_DATA = Object.freeze({
  Contacts: {
    folder: "contacts", service: "UnifiedContactsService",
    unsent: (contacts, accountId) => contacts.unsentOf?.(accountId) ?? 0,
    forget: async (contacts, accountId) => { await contacts.removeSource(`source_${accountId}`); await contacts.storage?.flushNow?.(); },
  },
  Calendar: {
    folder: "calendar", service: "UnifiedCalendarService",
    unsent: (calendar, accountId) => calendar.unsentOf(accountId),
    forget: (calendar, accountId) => calendar.forgetAccount(accountId),
  },
  Chat: { folder: "chat", service: "UnifiedChatService", forget: (chat, accountId) => chat.forgetAccount(accountId) },
  "Cloud Drives": {
    service: "StorageAccountService",
    forget: async (storage, accountId) => { const answer = await storage.notifyAccountRemoved(accountId); if (answer?.success === false) throw new Error(answer.reason); },
  },
  Mail: {
    folder: "mail", service: "UnifiedMailService",
    unsent: (mail, accountId) => mail.unsentOf(accountId),
    forget: (mail, accountId) => mail.forgetAccount(accountId),
    keeps: "Received mails stay readable; Empty Trash deletes those of a removed account for good (Mail's usage.md, M12).",
  },
  Phone: { folder: "voip", keeps: "The list of calls is the person's own history, not a copy of the account; nothing of it is asked for or sent again." },
});

/** @returns {Promise<{ count: number, apps: Record<string, number>, unknown: string[] }>} `unknown`: apps that can't be asked just now */
export async function unsentChanges(getService, accountId, log) {
  const apps = {}, unknown = [];
  for (const [app, { service, unsent }] of Object.entries(ACCOUNT_DATA)) {
    if (!unsent) continue;
    try {
      const running = await getService(service);
      const count = running ? await unsent(running, accountId) : 0;
      if (!Number.isInteger(count)) throw incompleteAnswer(`${app} gave no number`);
      if (count) apps[app] = count;
    } catch (error) {
      log?.warn?.("What an account still has to be sent could not be counted", { app, code: error?.code, error: error?.message });
      unknown.push(app);
    }
  }
  return { count: Object.values(apps).reduce((sum, count) => sum + count, 0), apps, unknown };
}

/** Removes everything of a removed account from this computer. @returns {Promise<string[]>} the apps in which something is left */
export async function forgetAccountData(getService, accountId, log) {
  const left = [];
  for (const [app, { service, forget }] of Object.entries(ACCOUNT_DATA)) {
    if (!forget) continue;
    try {
      const running = await getService(service);
      if (running) await forget(running, accountId);
    } catch (error) {
      log?.warn?.("What an app has of a removed account is not all gone; the next start goes on", { app, code: error?.code, error: error?.message });
      left.push(app);
    }
  }
  return left;
}
