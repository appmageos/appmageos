// Phone usage.md, "What the Assistant can do here": whatever lets the other side of a call hear the person or the
// room needs the person's yes, on every route; ending, holding and switching the microphone off need none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

const file = fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url));
const HOME = "/home/u", A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const line = (command) => ["run_shell_command", { command }];

function newLoop() {
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = path.dirname(file);
  Object.defineProperty(loop, "commands", { value: { catalogue: new AgentCatalogue({ document: JSON.parse(readFileSync(file, "utf8")) }), commands: new Map() } });
  return loop;
}

const HEARD = [
  ["answer", { callId: A }, `answer ${A}`], ["answerWithAgent", { callId: A }],
  ["holdAndAnswer", { activeCallId: A, incomingCallId: B }], ["endAndAnswer", { activeCallId: A, incomingCallId: B }],
  ["attachAgent", { callId: A, agentId: "default" }, `agent attach ${A}`], ["attachAgent", { callId: A, agentId: "default", mode: "assist" }, `agent attach ${A} --assist`],
  ["detachAgent", { callId: A }, `agent detach ${A}`], ["resume", { callId: A }, `resume ${A}`],
  ["swapCalls", { foregroundCallId: A, heldCallId: B }],
  ["setMuted", { callId: A, muted: false }], ["setMuted", { callId: A }], ["setMuted", { callId: A, muted: "true" }],
];
const QUIET = [["hangup", { callId: A }, `hangup ${A}`], ["hold", { callId: A }, `hold ${A}`], ["setMuted", { callId: A, muted: true }]];

const routes = ([method, params, cli]) => [
  ["os_rpc_call", { method: `VoipRpc.${method}`, params }],
  line(`os-cfg rpc call VoipRpc.${method} ${quote(JSON.stringify(params))}`),
  line(`os-cfg rpc call VoipRpc.${method} --params-base64 ${Buffer.from(JSON.stringify(params)).toString("base64url")}`),
  ...(cli ? [line(`os-cfg voip ${cli}`), line(`os-cfg system facts && os-cfg voip ${cli}`)] : []),
];

async function decided(loop, [tool, args], profile, mode) {
  loop.policyByThread.set("t", { mode, profile });
  const scope = { threadId: "t", homeDir: HOME, extraRoots: new Set(), userText: "" };
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
}

test("the other side hears the room only after a yes, on every route, in every profile and mode", { timeout: 60_000 }, async () => {
  const loop = newLoop();
  await loop.openTrail("t", { userText: "hello" });
  for (const row of HEARD) {
    for (const call of routes(row)) {
      assert.equal((await loop._riskClass(...call, {}))?.risk, "outward", JSON.stringify(call));
      for (const profile of BUILT_IN_PROFILES) for (const mode of ["assisted", "auto", "locked"]) assert.notEqual(await decided(loop, call, profile, mode), "allow", `${JSON.stringify(call)} ${profile.id} ${mode}`);
    }
    for (const profile of BUILT_IN_PROFILES) {
      const [method, params, cli] = row;
      loop.toolRegistry._threadProfiles.set("t", { profile, homeDir: HOME });
      for (const words of [["rpc", "call", `VoipRpc.${method}`, JSON.stringify(params)], ...(cli ? [["voip", ...cli.split(" ")]] : [])]) assert.equal((await loop.toolRegistry._authorizeSandboxOsCfg("t", words)).ok, false, `${words.join(" ")} from the sandbox, ${profile.id}`);
      const service = new AgentPermissionService({ getService: async () => null }, { policyOf: async () => ({ osCfg: "auto", shell: "auto", profile }), homeOf: () => HOME, declarationOf: (id) => loop.toolRegistry.declarationOf(id), riskOf: (...given) => loop._riskClass(...given) });
      for (const [toolName, args] of routes(row)) assert.notEqual((await service.evaluatePermissionRequest({ threadId: "t", toolName, args })).decision, "auto", `${JSON.stringify(args)} from a CLI runtime, ${profile.id}`);
    }
  }
});

test("ending a call, holding it and switching the microphone off are changes on this computer", async () => {
  const loop = newLoop();
  for (const row of QUIET) for (const call of routes(row)) assert.equal((await loop._riskClass(...call, {}))?.risk, "local-write", JSON.stringify(call));
});

/** Methods that don't open the microphone of a running call, and why. A new method of VoipRpc has to be sorted here or above. */
const NEITHER = {
  dial: "a new call: it asks because it reaches somebody", agentDial: "a new call: it asks because it reaches somebody", transfer: "the person's side of the call ends",
  reject: "ends a call", sendDtmf: "tones only", answerConsult: "words for the Assistant that is in the call already",
  setForegroundCall: "says which call is shown; no call is taken off hold", setInputDevice: "which microphone, not whether it is on", setOutputDevice: "the speaker",
  service: "not a method for callers", getServiceStatus: "reads", listAccounts: "reads", getAccountStatus: "reads", listCalls: "reads", getUiState: "reads", getCall: "reads", getHistory: "reads",
  getVoicemailStatus: "reads", getAudioRoutes: "reads", getAgentMediaState: "reads", deleteCall: "the history", clearHistory: "the history", retryRegistration: "the account", testAccount: "the account",
};
test("every method for calls is sorted: heard, quiet, or neither with a reason", () => {
  const source = readFileSync(new URL("../src/server/rpc/VoipRpc.js", import.meta.url), "utf8");
  const methods = [...new Set([...source.matchAll(/\basync (\w+)\(/gu)].map(([, name]) => name))].sort();
  assert.deepEqual([...new Set([...HEARD, ...QUIET].map(([name]) => name).concat(Object.keys(NEITHER)))].sort(), methods);
});
