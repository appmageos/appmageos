// `os-cfg accounts provision` also restores credential accounts (SIP VoIP such as Telnyx), not
// only API-key ones, so a restore brings the phone line back (2026-12-04).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { provisionAssistantSettings, provisionCredentialAccount } from "../src/bin/provision-accounts.js";

const entry = {
  provider: "sip-voip",
  label: "Telnyx",
  credentials: { providerPreset: "telnyx", server: "sip.telnyx.com", port: 5061, transport: "TLS", username: "user1", password: "secret-pw", callerIdNumber: "+13025550100" },
};

test("a credential account is added with its secrets kept out of config", async () => {
  const calls = [];
  const rpc = async (method, payload) => {
    calls.push([method, payload]);
    if (method === "AccountRpc.listAccounts") return [];
    if (method === "AccountRpc.addAccount") return { account: { id: "acc-1", health: "ok" } };
  };
  const r = await provisionCredentialAccount(entry, rpc);
  assert.deepEqual(r, { provider: "sip-voip", action: "created", accountId: "acc-1", health: "ok" });
  const [, payload] = calls.find(([m]) => m === "AccountRpc.addAccount");
  assert.equal(payload.providerId, "sip-voip");
  assert.equal(payload.label, "Telnyx");
  assert.equal(payload.credentials.password, "secret-pw");
  assert.equal(payload.config.username, "user1");
  assert.equal(payload.config.server, "sip.telnyx.com");
  assert.equal(payload.config.password, undefined, "no secret in config");
  assert.equal(payload.config.providerPreset, undefined);
});

test("the same account is not added twice", async () => {
  const rpc = async (method) => {
    if (method === "AccountRpc.listAccounts") return [{ id: "acc-1", providerId: "sip-voip", config: { username: "user1", server: "sip.telnyx.com" } }];
    throw new Error(`unexpected ${method}`);
  };
  const r = await provisionCredentialAccount(entry, rpc);
  assert.deepEqual(r, { provider: "sip-voip", action: "unchanged", accountId: "acc-1" });
});

// 2026-12-09: a cloud storage account (Backblaze B2) and its Cloud Drive in one provisioning run.
import { provisionCloudDrive } from "../src/bin/provision-accounts.js";

const b2 = { provider: "backblaze-b2", label: "Backblaze B2", credentials: { keyId: "k", applicationKey: "s", bucket: "b" }, cloudDrive: { label: "Cloud Drive" } };

test("an account without a username is matched by its label, not by any account of the provider", async () => {
  const added = [];
  const rpc = async (method, payload) => {
    if (method === "AccountRpc.listAccounts") return [{ id: "own-b2", providerId: "backblaze-b2", label: "My own B2", config: {} }];
    if (method === "AccountRpc.addAccount") { added.push(payload); return { account: { id: "demo-b2", health: "connected" } }; }
  };
  const r = await provisionCredentialAccount(b2, rpc);
  assert.equal(r.action, "created");
  assert.equal(added[0].config.bucket, "b");
  assert.equal(added[0].config.keyId, undefined, "the key id stays a secret");
});

test("the Cloud Drive is created once for the provisioning user", async () => {
  const calls = [];
  const rpc = async (method, payload) => {
    calls.push([method, payload]);
    if (method === "StorageRpc.listDrives") return [];
    if (method === "StorageRpc.createDrive") return { driveId: "d1", serviceState: "active" };
  };
  const r = await provisionCloudDrive(b2, "demo-b2", rpc, 1000);
  assert.deepEqual(r, { drive: "Cloud Drive", action: "created", driveId: "d1", state: "active" });
  assert.deepEqual(calls[1], ["StorageRpc.createDrive", { label: "Cloud Drive", accountId: "demo-b2", assignedUid: 1000 }]);
  const again = await provisionCloudDrive(b2, "demo-b2", async (m) => (m === "StorageRpc.listDrives" ? [{ driveId: "d1", accountId: "demo-b2", label: "Cloud Drive", serviceState: "active" }] : assert.fail(m)), 1000);
  assert.equal(again.action, "unchanged");
  assert.equal(await provisionCloudDrive({ ...b2, cloudDrive: undefined }, "demo-b2", rpc, 1000), null);
});

test("a B2 account listed with an empty user name is found again, so a re-run adds nothing", async () => {
  const rpc = async (method) => {
    if (method === "AccountRpc.listAccounts") return [{ id: "demo-b2", providerId: "backblaze-b2", label: "Backblaze B2", username: "", config: { bucket: "b" } }];
    throw new Error(`unexpected ${method}`);
  };
  assert.deepEqual(await provisionCredentialAccount(b2, rpc), { provider: "backblaze-b2", action: "unchanged", accountId: "demo-b2" });
});

// The plan of our development computers isn't in the public source.
const DEV_PLAN = new URL("../../../../../scripts/provisioning/ai-accounts.dev.json", import.meta.url);
test("the settings only the person may choose are refused by themselves; the others of the plan are saved", { skip: !existsSync(DEV_PLAN) }, async () => {
  const { assistant } = JSON.parse(readFileSync(DEV_PLAN, "utf8"));
  const saved = {}, plan = { ...assistant, enabled: true, routing: { chat: { mode: "auto" } } };
  const rpc = (refuses) => async (method, { settings, scope }) => {
    assert.deepEqual([method, scope], ["AiAgentRpc.saveAgentSettings", "user"]);
    if (refuses && "autoReviewer" in settings) throw Object.assign(new Error("PAGE_ONLY"), { code: "PAGE_ONLY" });
    Object.assign(saved, settings);
  };
  const report = await provisionAssistantSettings(plan, rpc(true));
  const { autoReviewer, ...others } = plan;
  assert.deepEqual(saved, others);
  assert.deepEqual(report.map(({ keys, action }) => [keys, action]), [[Object.keys(others), undefined], [["autoReviewer"], "skipped"]]);
  await provisionAssistantSettings(plan, rpc(false));
  assert.deepEqual(saved.autoReviewer, autoReviewer, "on a development image all of it");
  await assert.rejects(provisionAssistantSettings(plan, async () => { throw Object.assign(new Error("x"), { code: "OTHER" }); }), { code: "OTHER" });
});
