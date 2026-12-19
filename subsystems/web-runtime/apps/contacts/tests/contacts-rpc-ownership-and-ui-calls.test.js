import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { ContactsStateStore } from "../src/client/ContactsStateStore.js";
import { auditAppRpcUsage } from "../../../../../scripts/check-agent-rpc-usage.mjs";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const rpcSourceUrl = new URL("../../system-ui-server/src/server/rpc/ContactsRpc.js", import.meta.url);
const guidanceUrl = new URL("../docs/index.md", import.meta.url);

test("source-reviewed Contacts RPC ownership derives across its five built-in consumers", async () => {
  const [rpcSource, guidanceSource, appsSource, rpcContractSource] = await Promise.all([
    readFile(rpcSourceUrl, "utf8"), readFile(guidanceUrl, "utf8"), agentSourceText("apps"), agentSourceText("rpc")
  ]);
  const owners = ["Calendar", "Chat", "Contacts", "Mail", "Phone"].map(name => `org.appmage.${name}`);
  const block = rpcSource.match(/static ownerApps = \[([^\]]+)\]/u)?.[1];
  assert.ok(block);
  assert.deepEqual([...block.matchAll(/"(org\.appmage\.[^"]+)"/gu)].map(match => match[1]).sort(), [...owners].sort());
  const registered = new Set(BUILTIN_APPS.map(app => app.id));
  for (const owner of owners) assert.equal(registered.has(owner), true);
  const apps = JSON.parse(appsSource).apps;
  const methods = JSON.parse(rpcContractSource).methods;
  const contactsMethods = methods.filter(method => method.class === "ContactsRpc");
  assert.ok(contactsMethods.length > 0);
  for (const owner of owners) {
    const app = apps.find(item => item.id === owner);
    const usage = await auditAppRpcUsage(app, methods);
    assert.ok(usage.calls.some(call => call.id.startsWith("ContactsRpc.")), `${owner}: source use must be visible`);
    assert.equal(usage.findings.some(finding => finding.startsWith("ContactsRpc.")), false,
      "all literal contact calls now resolve to decorated owned methods");
    for (const method of contactsMethods) assert.equal(app.rpc.includes(method.id), true);
  }
  for (const method of contactsMethods) assert.deepEqual(method.ownerApps, owners);
  assert.match(guidanceSource, /Contacts/);
  assert.equal(apps.find(item => item.id === "org.appmage.Contacts").guidanceSource,
    "subsystems/web-runtime/apps/contacts/docs/index.md");
});

test("Contacts favorite and batch-list UI calls use decorated methods and exact payloads", async () => {
  const calls = [];
  const store = new ContactsStateStore({ rpc: async (method, payload) => { calls.push({ method, payload }); return { success: true }; } });
  store.state.contacts = [{ id: "contact-1", starred: false }];
  store.refreshContacts = async () => {};
  store.clearSelection = () => {};
  store.closeModal = () => {};
  await store.toggleStar("contact-1");
  await store.addContactsToList(["contact-1", "contact-2"], "list-1");
  assert.deepEqual(calls, [
    { method: "ContactsRpc.setFavorite", payload: { id: "contact-1", starred: true } },
    { method: "ContactsRpc.batchSetListMembership", payload: { contactIds: ["contact-1", "contact-2"], listId: "list-1", isMember: true } }
  ]);
  assert.equal(store.state.contacts[0].starred, true);
});
