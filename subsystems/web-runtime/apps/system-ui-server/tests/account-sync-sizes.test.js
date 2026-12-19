// sync-p1: storage per person (account-sync.md "Storage per person", user guide "How sync keeps
// your data safe"). The table there is measured here, on real encrypted records, so it stays true.
import test from "node:test";
import assert from "node:assert/strict";
import { newSyncKey, encryptRecord } from "../src/server/sync/SyncCrypto.js";
import { loadSettingsSchema, portableSettings } from "../src/server/helpers/os-config/SettingsSchema.js";

const key = newSyncKey();
const now = Date.now();
const size = (collection, id, data) => Buffer.byteLength(JSON.stringify({ id, payload: encryptRecord(key, collection, id, { data, modified: now }) }));

export const SAMPLES = {
  setting: () => size("settings-appearance", "appearance.accent", { value: "#3b82f6" }),
  bookmark: () => size("bookmarks", "b-0123456789abcdef", { title: "AppMageOS documentation: getting started", url: "https://os.appmage.example/docs/user/getting-started/download-and-verify", folder: "Work/Reading" }),
  tabsComputer: () => size("tabs", "laptop-1a2b3c4d", { name: "laptop", updatedAt: now, tabs: Array.from({ length: 20 }, (_, i) => ({ title: `An open page number ${i} with a normal title`, url: `https://news.example/articles/2026/12/${i}/a-normal-length-path` })) }),
  historyVisit: () => size("history", "h-0123456789abcdef", { url: "https://news.example/articles/2026/12/13/a-normal-length-path?ref=home", title: "A normal page title about something", visitedAt: now }),
  password: () => size("passwords", "p-0123456789abcdef", { origin: "https://login.example.com", username: "someone@example.com", password: "a-generated-password-20c", note: "", created: now, changed: now }),
  wifi: () => size("wifi", "wifi-0123456789abcdef01234567", { ssid: "Home network 5G", type: "psk", hidden: false, secret: "a passphrase of normal length" }),
  account: () => size("accounts", "acc_imap-smtp_abc123", { providerId: "imap-smtp", label: "Work mail", username: "someone@work.example", displayName: "Someone", services: { mail: { enabled: true, syncIntervalMinutes: 15 } }, config: { imapHost: "imap.work.example", imapPort: 993, smtpHost: "smtp.work.example", smtpPort: 587, security: "ssl" }, rule: "secret", credentials: { password: "an-app-password-16" } }),
  app: () => size("apps", "org.example.NotesApp", { appId: "org.example.NotesApp", name: "Notes", kind: "app" }),
};

test("measured record sizes stay within the documented table", async () => {
  const bytes = Object.fromEntries(Object.entries(SAMPLES).map(([k, f]) => [k, f()]));
  // Documented bounds (bytes per record), see account-sync.md "Storage per person".
  const bounds = { setting: 300, bookmark: 700, tabsComputer: 6000, historyVisit: 500, password: 600, wifi: 450, account: 1100, app: 350 };
  for (const [k, max] of Object.entries(bounds)) assert.ok(bytes[k] <= max, `${k}: ${bytes[k]} B is over ${max} B`);
  // All portable settings together: tens of KB at most.
  const settings = portableSettings(await loadSettingsSchema());
  const keys = settings.reduce((n, g) => n + (g.keys ? g.keys.length : 20), 0);
  assert.ok(keys * bytes.setting < 64 * 1024, `settings: ${keys} keys`);
  // A typical person: 300 bookmarks, 3 computers' tabs, 60 settings, 30 apps, 10 networks,
  // 5 accounts, 200 passwords: a few MB at most; with 90 days of history (~6000 visits) still under 5 MB.
  const typical = 300 * bytes.bookmark + 3 * bytes.tabsComputer + 60 * bytes.setting + 30 * bytes.app + 10 * bytes.wifi + 5 * bytes.account + 200 * bytes.password;
  assert.ok(typical < 1024 * 1024, `typical without history: ${typical}`);
  assert.ok(typical + 6000 * bytes.historyVisit < 5 * 1024 * 1024);
});

test("history keeps 90 days (and the Browser's newest 1000 pages); older visits leave the account", async () => {
  const { withHomes, computer, fakePortal, fakeSettings, DEFAULTS } = await import("./helpers/sync-harness.js");
  const path = await import("node:path");
  await withHomes(async (home) => {
    const portal = fakePortal();
    const svc = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
    await svc.setSync({ on: true, kinds: { history: true } });
    const day = 24 * 60 * 60 * 1000;
    const visit = (id, ago) => ({ id, data: { url: `https://${id}.example/`, title: id, visitCount: 1, lastVisitTime: Date.now() - ago * day } });
    await svc.reconcile("history", [visit("recent", 1), visit("old", 100)]);
    assert.deepEqual(portal.live("history").map((r) => r.id), ["recent"]);
    await svc.reconcile("history", [visit("recent", 1), visit("old", 100), visit("other", 2)]);
    assert.deepEqual(portal.live("history").map((r) => r.id).sort(), ["other", "recent"]);
  });
});
