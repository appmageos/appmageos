// Updating one app, every app of a source, or all of them asks the person as an install does: in every built-in
// profile, whichever way the Assistant or a terminal says it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { BUILT_IN_PROFILES, timedRuleFor } from "../src/server/ai/permissions/PermissionProfiles.js";

const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
loop.toolRegistry.discovery.contractsRoot = contractsRoot;
Object.defineProperty(loop, "commands", { value: { catalogue: new AgentCatalogue({ document: JSON.parse(readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8")) }), commands: new Map() } });

const all = { target: { appId: "org.appmage.AppCenter" }, kind: "command", id: "appcenter.updates.install", value: { confirm: true } };
const CALLS = {
  "Update all in App Center": ["os_semantic_ui", all],
  "Update all through the UI controller": ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target: all.target, operation: { kind: "command", id: all.id, value: all.value } } }],
  "every app of a source": ["os_rpc_call", { method: "AppCenterRpc.update", params: { provider: "flatpak" } }],
  "one app": ["os_rpc_call", { method: "AppCenterRpc.update", params: { provider: "flatpak", appId: "org.gnome.Calculator" } }],
  "os-cfg, every app of a source": ["run_shell_command", { command: "os-cfg app update flatpak" }],
  "os-cfg, one app": ["run_shell_command", { command: "os-cfg app update flatpak org.gnome.Calculator" }],
  "os-cfg beside another program": ["run_shell_command", { command: "true; os-cfg app update" }],
  "os-cfg calling the method": ["run_shell_command", { command: `os-cfg rpc call AppCenterRpc.update '{"provider":"flatpak"}'` }],
};

async function decided([tool, args], profile, mode) {
  const scope = { threadId: "t", homeDir: "/home/person", extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
}

for (const [name, call] of Object.entries(CALLS)) test(`${name}: never without a question`, async () => {
  await loop.openTrail("t", { userText: "update everything" });
  for (const profile of BUILT_IN_PROFILES) {
    assert.notEqual(await decided(call, profile, "assisted"), "allow", profile.id);
    assert.equal(await decided(call, profile, "locked"), "deny", `${profile.id}: a run that can't ask`);
  }
  const risk = (await loop._operationRisk(...call, { homeDir: "/home/person" })).risk;
  assert.equal(timedRuleFor(...call, risk), null, "no yes for 15 minutes covers the next one");
});
