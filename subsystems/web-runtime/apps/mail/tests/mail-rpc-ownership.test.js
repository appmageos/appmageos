import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { auditAppRpcUsage } from "../../../../../scripts/check-agent-rpc-usage.mjs";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const rpcSourceUrl = new URL("../../system-ui-server/src/server/rpc/MailRpc.js", import.meta.url);
const storeUrl = new URL("../src/client/MailStateStore.js", import.meta.url);
const guidanceUrl = new URL("../docs/usage.md", import.meta.url);

test("Mail RPC ownership and delivery guidance derive from source into its app contract", async () => {
  const [rpcSource, storeSource, guidanceSource, appsSource, rpcContractSource] = await Promise.all([
    readFile(rpcSourceUrl, "utf8"), readFile(storeUrl, "utf8"), readFile(guidanceUrl, "utf8"),
    agentSourceText("apps"), agentSourceText("rpc")
  ]);
  const appId = "org.appmage.Mail";
  assert.ok(BUILTIN_APPS.some(app => app.id === appId));
  assert.match(rpcSource, /static ownerApps = \["org\.appmage\.Mail"\]/u);
  for (const method of ["getInboxes", "getMessages", "getThread", "getOutbox"]) {
    assert.match(storeSource, new RegExp(`MailRpc\\.${method}`, "u"));
  }
  assert.match(guidanceSource, /New Message/u);
  assert.match(guidanceSource, /queued outbox|outbox/u);
  const app = JSON.parse(appsSource).apps.find(item => item.id === appId);
  assert.equal(app.coverage.guidance, "present");
  assert.equal(app.package.name, "mail");
  const methods = JSON.parse(rpcContractSource).methods;
  const mailMethods = methods.filter(method => method.class === "MailRpc");
  assert.ok(mailMethods.length > 0);
  for (const method of mailMethods) {
    assert.deepEqual(method.ownerApps, [appId]);
    assert.equal(app.rpc.includes(method.id), true);
  }
  const usage = await auditAppRpcUsage(app, methods);
  assert.ok(usage.calls.some(call => call.id === "MailRpc.getMessages" && call.source.endsWith("MailStateStore.js")));
  assert.equal(usage.findings.some(finding => finding.startsWith("MailRpc.")), false);
});
