// Settings lists Online Accounts (e.g. Backblaze B2) in the Cloud Drive, Sync and Backup
// dialogs. Root1's storage vault only knows an account once StorageRpc has mirrored it
// (materializeStorageAccount). Before 2026-12-09 only createDrive did that, so a backup or
// sync on an Online Account failed in Root1 with "Invalid backup policy.".
import test from "node:test";
import assert from "node:assert/strict";
import StorageRpc from "../src/server/rpc/StorageRpc.js.transpiled.mjs";
import StorageAccountService from "../src/server/services/StorageAccountService.js";

function harness() {
  const vault = new Map();
  const calls = [];
  const storage = {
    async get(id) { if (!vault.has(id)) throw new Error("not found"); return vault.get(id); },
    async add(payload) { vault.set(payload.accountId, { ...payload, health: "validating" }); calls.push(["add", payload.accountId]); return payload; },
  };
  for (const name of ["createDrive", "createSyncPolicy", "createSyncPolicies", "createHomeSync", "createBackup"]) {
    storage[name] = async (payload) => {
      const ids = Array.isArray(payload) ? payload.map((p) => p.accountId) : [payload.accountId];
      for (const id of ids) if (!vault.has(id)) throw new Error("Invalid backup policy.");
      for (const id of ids) if (vault.get(id).health === "validating") throw new Error("storage account is not usable");
      calls.push([name, ids]);
      return { ok: true };
    };
  }
  const online = { id: "oa-b2", providerId: "backblaze-b2", label: "Backblaze B2", config: { bucket: "demo-bucket", endpoint: "https://s3.example.test" } };
  const userAccounts = {
    getAccount: (id) => (id === online.id ? online : null),
    getCredentials: async () => ({ keyId: "key-id", applicationKey: "application-key" }),
  };
  // Root1's validation job finishes a moment after the add.
  const realGet = storage.get;
  let validatingReads = 0;
  storage.get = async (id) => { const account = await realGet(id); if (account.health === "validating" && ++validatingReads >= 2) account.health = "usable"; return account; };
  const appServer = { getService: (name) => ({ StorageAccountService: storage, UserAccountService: userAccounts }[name] || null) };
  return { rpc: new StorageRpc(null, appServer), vault, calls };
}

const cases = {
  createDrive: { label: "Cloud Drive", accountId: "oa-b2" },
  createSyncPolicy: { label: "Showcase", accountId: "oa-b2", sourceKind: "user-home", assignedUid: 1000, relativePath: "Sync", mode: "two-way" },
  createSyncPolicies: { policies: [{ label: "Showcase", accountId: "oa-b2", sourceKind: "user-home", assignedUid: 1000, relativePath: "Sync", mode: "two-way" }] },
  createHomeSync: { accountId: "oa-b2", assignedUid: 1000, classes: ["documents"] },
  createBackup: { label: "My backup", accountId: "oa-b2", sources: [{ classId: "user-home", assignedUid: 1000 }] },
};

for (const [method, payload] of Object.entries(cases)) {
  test(`${method} mirrors the Online Account into the storage vault first`, async () => {
    const { rpc, vault, calls } = harness();
    const result = await rpc[method](payload, { elevationToken: "user-scope" });
    assert.deepEqual(result, { ok: true });
    assert.equal(vault.get("oa-b2")?.bucket, "demo-bucket");
    assert.equal(vault.get("oa-b2")?.accessKeyId, "key-id");
    assert.deepEqual(calls[0], ["add", "oa-b2"]);
    assert.equal(calls[1][0], method);
  });
}

test("an account already in the vault is not added again", async () => {
  const { rpc, vault, calls } = harness();
  vault.set("oa-b2", { accountId: "oa-b2" });
  await rpc.createBackup(cases.createBackup, { elevationToken: "user-scope" });
  assert.deepEqual(calls.map((c) => c[0]), ["createBackup"]);
});

// The session agent accepts exactly these fields (valid_account_state_payload).
test("removing an Online Account sends the session agent the two fields it accepts", async () => {
  const sent = [];
  const service = Object.assign(Object.create(StorageAccountService.prototype), { mutate: async (args) => sent.push(args) });
  await service.notifyAccountRemoved("oa-b2", { force: true });
  assert.deepEqual(sent, [["storage-account-sync-state", JSON.stringify({ accountId: "oa-b2", action: "removed" })]]);
});
