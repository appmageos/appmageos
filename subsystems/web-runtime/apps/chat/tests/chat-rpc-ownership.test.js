import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { auditAppRpcUsage } from "../../../../../scripts/check-agent-rpc-usage.mjs";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const rpcSourceUrl = new URL("../../system-ui-server/src/server/rpc/ChatRpc.js", import.meta.url);
const componentUrl = new URL("../src/client/components/OsChatApp.js", import.meta.url);
const storeUrl = new URL("../src/client/ChatStateStore.js", import.meta.url);
const guidanceUrl = new URL("../docs/usage.md", import.meta.url);

test("Chat RPC ownership and delivery guidance derive into its app contract", async () => {
  const [rpcSource, componentSource, storeSource, guidanceSource, appsSource, rpcContractSource] = await Promise.all([
    readFile(rpcSourceUrl, "utf8"), readFile(componentUrl, "utf8"), readFile(storeUrl, "utf8"),
    readFile(guidanceUrl, "utf8"), agentSourceText("apps"), agentSourceText("rpc")
  ]);
  const appId = "org.appmage.Chat";
  assert.ok(BUILTIN_APPS.some(app => app.id === appId));
  assert.match(rpcSource, /static ownerApps = \["org\.appmage\.Chat"\]/u);
  assert.match(componentSource, /store\.openDirect/u);
  assert.match(storeSource, /ChatRpc\.createDirectConversation/u);
  assert.match(storeSource, /ChatRpc\.getConversations/u);
  assert.match(guidanceSource, /Send a message/);
  const app = JSON.parse(appsSource).apps.find(item => item.id === appId);
  assert.equal(app.coverage.guidance, "present");
  assert.equal(app.package.name, "chat");
  const methods = JSON.parse(rpcContractSource).methods;
  const chatMethods = methods.filter(method => method.class === "ChatRpc");
  assert.ok(chatMethods.length > 0);
  for (const method of chatMethods) {
    assert.deepEqual(method.ownerApps, [appId]);
    assert.equal(app.rpc.includes(method.id), true);
  }
  const usage = await auditAppRpcUsage(app, methods);
  assert.equal(usage.findings.some(finding => finding.startsWith("ChatRpc.")), false,
    "literal app-owned Chat RPC calls must have explicit derived ownership");
});
