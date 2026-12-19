// sync-p1 review: online-account records are token-free by construction. config and services are
// allow-listed from the provider's own form fields and supported services; a sign-in (OAuth) record
// carries no config and no credentials; a locked keyring skips the round instead of syncing an
// account without its secret; and accounts sync only for a login that opted in.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { accountsAdapter } from "../src/server/sync/PersonalSync.js";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } from "./helpers/sync-harness.js";

const IMAP = { authMode: "credentials", authType: "credentials", supportedServices: ["mail"],
  getAuthSpec: () => ({ fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }, { name: "imapHost", type: "text" }, { name: "imapPort", type: "number" }] }) };
const GOOGLE = { authMode: "oauth2", authType: "oauth2", supportedServices: ["mail", "calendar"], getAuthSpec: () => ({ fields: [] }) };
const providerOf = (id) => ({ "imap-smtp": IMAP, google: GOOGLE })[id] || null;

const accounts = (list, creds) => ({ listAccounts: async () => list, getCredentials: async (id) => { if (creds instanceof Error) throw creds; return creds[id]; }, addAccount: async () => {} });

test("config, services and credentials keep only the provider's declared fields; sign-in records carry none", async () => {
  const list = [
    { id: "a1", providerId: "imap-smtp", label: "Work", username: "me@w", authMode: "credentials",
      config: { imapHost: "imap.w", imapPort: 993, oauthState: "leak-1", accessToken: "leak-2", debugBlob: { refreshToken: "leak-3" } },
      services: { mail: { enabled: true, syncIntervalMinutes: 15, status: "action_required", cursor: "leak-4" }, other: { enabled: true, token: "leak-5" } } },
    { id: "g1", providerId: "google", label: "Google", username: "me@g", authMode: "oauth2",
      config: { tokenExpiry: 123, scope: "leak-6", idToken: "leak-7" }, services: { mail: { enabled: true, accessToken: "leak-8" } } },
  ];
  const creds = { a1: { email: "me@w", password: "app-pass", refreshToken: "leak-9", session: "leak-10" }, g1: { accessToken: "leak-11", refreshToken: "leak-12" } };
  const out = await accountsAdapter({ accounts: accounts(list, creds), providerOf }).local();
  const [imap, google] = out.map((o) => o.data);
  assert.deepEqual(imap.config, { imapHost: "imap.w", imapPort: 993 });
  assert.deepEqual(imap.services, { mail: { enabled: true, syncIntervalMinutes: 15 } });
  assert.deepEqual(imap.credentials, { email: "me@w", password: "app-pass" });
  assert.equal(google.rule, "sign-in");
  assert.equal(google.config, undefined);
  assert.equal(google.credentials, undefined);
  assert.deepEqual(google.services, { mail: { enabled: true } });
  assert.doesNotMatch(JSON.stringify(out), /leak-/);
});

test("an account whose provider isn't known here, or whose secret can't be read, isn't sent without it", async () => {
  const list = [{ id: "x1", providerId: "mystery", authMode: "credentials", config: { a: 1 } }, { id: "a1", providerId: "imap-smtp", authMode: "credentials" }];
  assert.deepEqual(await accountsAdapter({ accounts: accounts(list, { a1: undefined }), providerOf }).local(), [],
    "no provider metadata: nothing to allow-list; no secret: an empty account isn't synced over a good one");
  const locked = Object.assign(new Error("The keyring is locked"), { code: "KEYRING_LOCKED" });
  await assert.rejects(accountsAdapter({ accounts: accounts(list, locked), providerOf }).local(), { code: "SYNC_KEYRING_LOCKED" });
});

test("a locked keyring skips the round: nothing on the account is deleted or replaced", () => withHomes(async (home) => {
  const portal = fakePortal();
  const svc = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  const good = { a1: { email: "me@w", password: "p" } };
  const list = [{ id: "a1", providerId: "imap-smtp", label: "Work", username: "me@w", authMode: "credentials" }];
  svc.personalOverride = { accounts: accountsAdapter({ accounts: accounts(list, good), providerOf }) };
  await svc.setSync({ on: true });
  await svc.syncPersonal("accounts");
  const before = portal.live("accounts").map((r) => r.payload);
  svc.personalOverride.accounts = accountsAdapter({ accounts: accounts(list, Object.assign(new Error("locked"), { code: "KEYRING_LOCKED" })), providerOf });
  await assert.rejects(svc.syncPersonal("accounts"), { code: "SYNC_KEYRING_LOCKED" });
  assert.deepEqual(portal.live("accounts").map((r) => r.payload), before);
}));

test("accounts sync only for a login that opted in", () => withHomes(async (home) => {
  const portal = fakePortal();
  const svc = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  let listed = 0;
  svc.personalOverride = { accounts: accountsAdapter({ accounts: { listAccounts: async () => { listed += 1; return []; }, getCredentials: async () => null }, providerOf }) };
  await svc.setSync({ on: true, kinds: { accounts: false } });
  await svc.syncNow();
  assert.equal(listed, 0);
  assert.equal(portal.live("accounts").length, 0);
  assert.equal((await svc.syncPersonal("accounts")).off, true);
}));
