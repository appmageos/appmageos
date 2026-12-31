import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const rpcSourceUrl = new URL("../../system-ui-server/src/server/rpc/AiAgentRpc.js", import.meta.url);
const componentUrl = new URL("../src/client/components/OsAgentApp.js", import.meta.url);
const guidanceUrl = new URL("../docs/usage.md", import.meta.url);

test("Assistant RPC ownership and focused guidance derive into the built-in app contract", async () => {
  const [rpcSource, componentSource, guidanceSource, appsSource, rpcContractSource] = await Promise.all([
    readFile(rpcSourceUrl, "utf8"), readFile(componentUrl, "utf8"),
    readFile(guidanceUrl, "utf8"), agentSourceText("apps"), agentSourceText("rpc")
  ]);
  const appId = "org.appmage.Agent";
  assert.ok(BUILTIN_APPS.some(app => app.id === appId));
  assert.match(rpcSource, /static ownerApps = \["org\.appmage\.Agent"\]/u);
  for (const method of ["chat", "getHistory", "getActiveTurnStatus", "resumeToolApproval", "listThreads", "stopTurn"]) {
    assert.match(componentSource, new RegExp(`AiAgentRpc\\.${method}`, "u"), `${method}: app use must be source-visible`);
  }
  assert.match(guidanceSource, /Review tool approval/);
  const app = JSON.parse(appsSource).apps.find(item => item.id === appId);
  assert.equal(app.package.name, "agent");
  assert.equal(app.coverage.guidance, "present");
  const methods = JSON.parse(rpcContractSource).methods.filter(item => item.id.startsWith("AiAgentRpc."));
  assert.ok(methods.some(method => method.ownerApps.includes(appId)));
  for (const method of methods) {
    // Settings › Assistant uses some of them too, a few of them alone; no other app does.
    assert.ok(method.ownerApps.length > 0, method.id);
    assert.deepEqual(method.ownerApps.filter(id => ![appId, "org.appmage.Settings"].includes(id)), [], method.id);
    if (method.ownerApps.includes(appId)) assert.equal(app.rpc.includes(method.id), true, `${method.id}: Assistant contract should reference the owning method`);
  }
});
