// The same action, reached as an app command or as an RPC method, asks the person the same.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
const entry = (id) => catalogue.entries.find((item) => item.id === id);

/** What a profile decides about an operation, by what the catalogue says of it. */
function decided(id, profile, mode = "assisted") {
  const { risk, everyday } = entry(id);
  const [, app, command] = /^app:([^:]+):(.+)$/u.exec(id) ?? [];
  return decidePermission({
    toolName: app ? "os_semantic_ui" : "os_rpc_call",
    args: app ? { kind: "command", id: command, target: { appId: app } } : { method: id.slice(4), params: {} },
    scope: { homeDir: "/home/person" }, operationRisk: { risk, ...(everyday ? { everyday } : {}) },
    policy: { profile, mode, osCfg: "approval" }, categoryOf: { os_semantic_ui: "osCfg", os_rpc_call: "osCfg" },
  }).decision;
}

for (const [command, ...methods] of [
  ["app:org.appmage.Studio:studio.preview.share", "rpc:StudioRpc.previewShare"],
  ["app:org.appmage.AppCenter:appcenter.app.change", "rpc:AppCenterRpc.install", "rpc:AppCenterRpc.uninstall"],
  ["app:org.appmage.AppCenter:appcenter.repository.add", "rpc:AppCenterRpc.addRepository"],
]) test(`${command} never runs without a question, as its RPC method, in every profile`, () => {
  for (const profile of BUILT_IN_PROFILES) for (const method of methods) {
    assert.notEqual(decided(method, profile), "allow", `${profile.id}: ${method}`);
    assert.notEqual(decided(command, profile), "allow", profile.id); // asked, or refused where the profile allows no such thing
    assert.equal(decided(command, profile, "locked"), "deny", `${profile.id}: a run that can't ask`);
  }
});

test("what sends to other people, replaces or joins what was there, installs an app or trusts a source of apps, never runs without a question", () => {
  for (const method of ["ChatRpc.addReaction", "ChatRpc.createGroup", "MailRpc.retryOutbox", "VoipRpc.answerWithAgent", "CalendarRpc.resolveConflict",
    "ContactsRpc.mergeContacts", "CaptureRpc.trimRecording",
    "AppStoreRpc.install", "AppStoreRpc.update", "CreationRpc.installApp", "CreationRpc.updateApp",
    "CreationRpc.allowSource"]) {
    for (const profile of BUILT_IN_PROFILES) assert.notEqual(decided(`rpc:${method}`, profile), "allow", `${profile.id}: ${method}`);
  }
});
