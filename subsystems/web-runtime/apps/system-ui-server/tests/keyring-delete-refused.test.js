// KeyringService.deleteSecret answers { success: false } when the keyring is locked or can't be written; it doesn't throw.
// Whoever deletes a secret says so then, instead of calling it gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { AppSecrets } from "../src/server/app-runtime/AppSecrets.js";
import { keyringItems, keyringStore } from "../src/server/creations/PublisherKeys.js";
import { keyringLogins } from "../src/server/services/appmage-account-logins.js";

test("a keyring that refuses to delete: no store calls the secret gone", async () => {
  const items = [{ id: "one", attributes: { type: "kind", loginId: "login", } }, { id: "two", attributes: { "appmage-app": "org.x.App", "appmage-app-key": "token" } }];
  const keyring = { getKeyringByAlias: () => ({ path: "/k/default.db" }), initKeyrings: async () => {}, getDatabases: async () => [{ path: "/k/default.db", name: "default", isDefault: true, locked: false }],
    getSecrets: async () => ({ success: true, items }), deleteSecret: async () => ({ success: false, code: "KEYRING_LOCKED", error: "Locked" }) };
  await assert.rejects(keyringItems(keyring, "kind").remove("one"), { code: "KEYRING_FAILED" });
  await assert.rejects(keyringStore(keyring, "kind").remove(), { code: "KEYRING_FAILED" });
  await assert.rejects(keyringLogins(keyring, "kind").remove("login"), { code: "KEYRING_FAILED" });
  const secrets = new AppSecrets({ keyring: () => keyring });
  await assert.rejects(secrets.delete("org.x.App", "token"), { code: "KEYRING_FAILED" });
  await assert.rejects(secrets.clear("org.x.App"), { code: "KEYRING_FAILED" });
});

test("nobody drops the answer of deleteSecret", async () => {
  const apps = path.resolve(import.meta.dirname, "../.."), found = [];
  for (const app of await readdir(apps)) {
    for (const file of await readdir(path.join(apps, app, "src"), { recursive: true }).catch(() => [])) {
      if (!file.endsWith(".js") || file.includes("transpiled")) continue;
      const text = await readFile(path.join(apps, app, "src", file), "utf8");
      if (/^[ \t]*(?:(?:if|for) \(.*\) )?await [\w.?]+\.deleteSecret\(/mu.test(text)) found.push(`${app}/src/${file}`);
    }
  }
  assert.deepEqual(found, []);
});
