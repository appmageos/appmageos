// app-spec §11.3: every app command says what the Assistant needs before running it,
// as every RPC method names its permission.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appCommandRiskProblems } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { runCheck } from "../src/server/creations/CreationChecks.js";
import { effectiveRisk } from "../src/server/app-runtime/AppCommands.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const cmd = (extra) => ({ id: "x.do", kind: "feature-command", source: "apps/x/X.js", field: "doIt", ...extra });

test("the catalogue generator refuses an app command without a risk", async () => {
  assert.match(appCommandRiskProblems([cmd({})])[0], /x\.do .*no risk/u);
  assert.match(appCommandRiskProblems([cmd({ risk: "harmless" })])[0], /unknown risk "harmless"/u);
  assert.match(appCommandRiskProblems([cmd({ risk: "outward", everyday: true })])[0], /everyday command is a local change/u);
  assert.deepEqual(appCommandRiskProblems([cmd({ risk: "read" }), cmd({ risk: "local-write", everyday: true }), { id: "app.state.read", kind: "feature-query" }]), []);
  // ... and the generator throws on them, as it does for an RPC without its permission.
  const sources = await readFile(path.resolve(import.meta.dirname, "../../../../../scripts/lib/agent-sources.mjs"), "utf8");
  assert.match(sources, /appCommandRiskProblems\([\s\S]{0,160}throw new Error/u);
  // Every first-party command carries one now.
  const catalogue = JSON.parse(await readFile(path.resolve(import.meta.dirname, "../../../../../project/agent-contracts/generated/catalogue.json"), "utf8"));
  const all = [...catalogue.sources.apps.apps.flatMap((a) => a.commands), ...(catalogue.sources.ui.shellFeatures?.commands || [])];
  assert.deepEqual(appCommandRiskProblems(all), []);
});

test("the creation check refuses a command() without a risk", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cmd-risk-"));
  const folder = path.join(home, "creation");
  const files = {
    "creation.json": { kind: "app", id: "local.me.Water", name: "Water", request: "make an app" },
    "app.json": { id: "local.me.Water", kind: "app", name: "Water", launch: { mode: "component", component: { module: "src/client/components/WaterApp.js", export: "WaterApp" } }, backend: { mode: "none" }, permissions: [] },
    "src/client/components/WaterApp.js": "export class WaterApp { add = command({ id: \"water.add\", description: \"Add a glass\", inputSchema: { type: \"object\", properties: {} } }, () => {}); }\n",
  };
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  const deps = { themeTokens: async () => ({}), render: async () => ({}), artifacts: path.join(home, "artifacts") };
  const missing = await runCheck(folder, deps);
  assert.match(missing.errors.join(" "), /command "water\.add" has no risk/u);
  await writeFile(path.join(folder, files["app.json"].launch.component.module),
    "export class WaterApp { add = command({ id: \"water.add\", description: \"Add a glass\", inputSchema: { type: \"object\", properties: {} }, risk: \"local-write\" }, () => {}); }\n");
  const tagged = await runCheck(folder, deps);
  assert.doesNotMatch(tagged.errors.join(" "), /has no risk/u);
});

test("an installed app's command with no known risk counts as the most restrictive", () => {
  assert.equal(effectiveRisk(undefined, []), "destructive");
  assert.equal(effectiveRisk("bogus", []), "destructive");
  assert.equal(effectiveRisk("read", []), "read");
});

test("the Assistant asks before an outward app command, and before an unknown one on an installed app", async () => {
  const entries = new Map([
    ["app:org.appmage.Browser:browser.page.submit", { id: "app:org.appmage.Browser:browser.page.submit", risk: "outward" }],
  ]);
  const catalogue = { load: async () => catalogue, get: (id) => entries.get(id) || null,
    apps: [{ id: "org.appmage.Browser", name: "Browser", aliases: [] }, { id: "local.me.Water", name: "Water", aliases: [], external: true }] };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async () => ({}) }, quiet);
  Object.defineProperty(loop, "commands", { value: { catalogue } });
  const ask = async (appId, id) => {
    const operationRisk = await loop._operationRisk("os_semantic_ui", { kind: "command", id, target: { appId } });
    return { operationRisk, decision: decidePermission({ toolName: "os_semantic_ui", args: {}, operationRisk, categoryOf: { os_semantic_ui: "osCfg" }, policy: { osCfg: "allow" } }) };
  };
  const submit = await ask("org.appmage.Browser", "browser.page.submit");
  assert.equal(submit.operationRisk.risk, "outward");
  assert.equal(submit.decision.decision, "ask");
  assert.equal(submit.decision.outward, true);
  const unknown = await ask("local.me.Water", "water.secret-send");
  assert.equal(unknown.operationRisk?.risk, "outward");
  assert.equal(unknown.decision.decision, "ask");
  // A built-in app's runtime command (a menu item) keeps the thread's policy.
  assert.equal((await ask("org.appmage.Browser", "app.menu.invoke")).operationRisk, null);
});
