import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { validatePlan, validateEvidence, ROOT, qualifyApp, qualificationContext, retainCheckOutput } from "../qualify-app.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import {readQualificationPlan} from "../lib/app-qualification-plan.mjs";
import { agentSource, writeAgentSourcesFixture } from "../lib/agent-catalogue-sources.mjs";
const apps = (await agentSource("apps")).apps;
const app = apps.find(item => item.id === "org.appmage.Calculator");
const loaded=await readQualificationPlan(ROOT,app);
assert.deepEqual(loaded.findings,[]);
const guidance=loaded.authored;
test("qualified Calculator plan accounts for generated commands and all gates", () => assert.deepEqual(validatePlan(app, guidance), []));
test("check output is private, digest-bound, unique and retained even for failure output", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "app-qualification-output-"));
  try {
    const output = "fixture stdout\nfixture failure stderr";
    const first = await retainCheckOutput(directory, "org.appmage.Fixture", "installed", "fixture stdout", "fixture failure stderr");
    const second = await retainCheckOutput(directory, "org.appmage.Fixture", "installed", "fixture stdout", "fixture failure stderr");
    assert.notEqual(first.outputPath, second.outputPath);
    assert.equal(await readFile(path.join(directory, first.outputPath), "utf8"), output);
    assert.equal(first.outputDigest, `sha256:${createHash("sha256").update(output).digest("hex")}`);
    assert.equal((await stat(path.join(directory, first.outputPath))).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(path.join(directory, first.outputPath)))).mode & 0o777, 0o700);
    await assert.rejects(retainCheckOutput(directory, "../escape", "installed", "", ""), /Invalid evidence identity/u);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("isolated unqualified app is rejected with concrete missing inventory/plan findings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "app-qualification-missing-plan-"));
  const appId = "org.appmage.UnqualifiedFixture";
  try {
    await mkdir(path.join(directory, "project/agent-contracts/generated"), { recursive: true });
    await writeFile(path.join(directory, "component.js"), "export class Fixture {}\n");
    await writeFile(path.join(directory, "guidance.json"), JSON.stringify({ appId }));
    await writeAgentSourcesFixture(directory,{apps:{ apps: [{ id: appId, component: { source: "component.js" }, guidanceSource: "guidance.json" }] }});
    const result = await qualifyApp(appId, { root: directory });
    assert.equal(result.passed, false);
    assert.ok(result.findings.includes("Qualification plan missing"));
    assert.ok(result.findings.includes("Reviewed exhaustive operation inventory required"));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("missing command, job mapping, verification, human gate and unsupported jobs fail closed", () => {
  for (const mutate of [
    value => value.operationInventory.jobs.splice(0, 1),
    value => { for (const check of value.qualification.checks) check.jobs = check.jobs?.slice(1); }, // no check has the first job any more
    value => { delete value.operationInventory.jobs[0].verification; },
    value => { for (const check of value.qualification.checks) check.gates = check.gates.filter(gate => gate !== "human-binding"); },
    value => value.operationInventory.unsupportedJobs.push({ id: "unimplemented-operation", reason: "not done" })
  ]) {
    const candidate = structuredClone(guidance); mutate(candidate);
    assert.ok(validatePlan(app, candidate).length);
  }
});
test("stale, skipped, failed, dispatch-only, missing-job and incomplete cleanup evidence fails", () => {
  const fingerprint = "test-fingerprint";
  const evidence = { schemaVersion: 1, appId: app.id, fingerprint,
    checks: guidance.qualification.checks.map(check => ({ id: check.id, passed: true, code: 0, skipped: false,
      outputDigest: `sha256:${"a".repeat(64)}`, live: { cleanup: true, exactTarget: true, jobs: check.jobs, gates: check.gates } })) };
  assert.deepEqual(validateEvidence(app.id, fingerprint, guidance.qualification, evidence), []);
  for (const mutate of [
    value => { value.fingerprint = "old"; }, value => { value.checks[0].skipped = true; },
    value => { value.checks[0].code = 1; }, value => { delete value.checks[1].live; },
    value => { value.checks[1].live.jobs = []; }, value => { value.checks[1].live.cleanup = false; }
  ]) { const candidate = structuredClone(evidence); mutate(candidate); assert.ok(validateEvidence(app.id, fingerprint, guidance.qualification, candidate).length); }
});

test("SDK, shared implementation and manifest changes invalidate actual qualification fingerprints; guide prose does not",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"qualification-source-closure-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const packageRoot="subsystems/web-runtime/apps/calculator";
  const sdk="subsystems/web-runtime/packages/app-sdk";
  for(const directory of ["project/agent-contracts/generated",`${packageRoot}/tests`,`${packageRoot}/docs`,`${sdk}/src/client`]) await mkdir(path.join(root,directory),{recursive:true});
  const component="export class Fixture {}\n";
  await writeFile(path.join(root,"component.js"),component);
  await writeFile(path.join(root,"fixture.test.js"),"// source-only fixture, never executed\n");
  await writeFile(path.join(root,sdk,"package.json"),'{}');
  await writeFile(path.join(root,sdk,"index.js"),'export { value } from "./shared.js";\n');
  await writeFile(path.join(root,sdk,"shared.js"),'export const value=1;\n');
  await writeFile(path.join(root,sdk,"src/client/index.js"),'// browser SDK entry\n');
  const manifest=`${packageRoot}/app.json`,docs=`${packageRoot}/docs/index.md`;
  await writeFile(path.join(root,manifest),'{}');await writeFile(path.join(root,docs),'# A guide\n');
  const generated={...app,component:{source:"component.js"},commands:app.commands.map(command=>({...command,source:"component.js"})),states:[],package:{name:"calculator",source:manifest},guidanceSource:docs};
  const plan=structuredClone(guidance);
  plan.operationInventory.sourceDigest=`sha256:${createHash("sha256").update(component).digest("hex")}`;
  plan.operationInventory.reviewedSources=[];
  for(const check of plan.qualification.checks)check.files=["fixture.test.js"];
  for(const job of plan.operationInventory.jobs)job.test="fixture.test.js";
  await writeFile(path.join(root,packageRoot,"tests/qualification.json"),JSON.stringify(plan));
  await writeAgentSourcesFixture(root,{cli:{commands:[]},rpc:{methods:[]},ui:{batches:[]}});
  await writeAgentSourcesFixture(root,{apps:{apps:[generated]}});
  const before=await qualificationContext(app.id,root);assert.deepEqual(before.findings,[]);
  const unreviewed={...generated,commands:[...generated.commands,{id:"app.tab.new",kind:"live-command",source:"component.js"}]};
  await writeAgentSourcesFixture(root,{apps:{apps:[unreviewed]}});
  const rejected=await qualifyApp(app.id,{root,run:true});
  assert.equal(rejected.passed,false);
  assert.ok(rejected.findings.includes("unreviewed semantic capability: app.tab.new"));
  const rpcGenerated={...generated,rpc:["FixtureRpc.read"]};
  await writeAgentSourcesFixture(root,{apps:{apps:[rpcGenerated]}});
  await writeAgentSourcesFixture(root,{rpc:{methods:[{id:"FixtureRpc.read",ownerApps:["org.appmage.Other"]}]}});
  const wrongOwner=structuredClone(plan);
  wrongOwner.operationInventory.jobs[0].execution={kind:"rpc",reference:"FixtureRpc.read"};
  await writeFile(path.join(root,packageRoot,"tests/qualification.json"),JSON.stringify(wrongOwner));
  const ownership=await qualifyApp(app.id,{root,run:true});
  assert.equal(ownership.passed,false);
  assert.ok(ownership.findings.some(finding=>finding.includes("execution must resolve to an exact generated contract")));
  await writeFile(path.join(root,packageRoot,"tests/qualification.json"),JSON.stringify(plan));
  await writeAgentSourcesFixture(root,{rpc:{methods:[]}});
  await writeAgentSourcesFixture(root,{apps:{apps:[generated]}});
  await writeFile(path.join(root,docs),'# Revised human guidance\n');
  assert.equal((await qualificationContext(app.id,root)).fingerprint,before.fingerprint);
  await writeFile(path.join(root,sdk,"shared.js"),'export const value=2;\n');
  const changed=await qualificationContext(app.id,root);assert.notEqual(changed.fingerprint,before.fingerprint);
  await writeFile(path.join(root,manifest),'{"permissions":["changed"]}');
  assert.notEqual((await qualificationContext(app.id,root)).fingerprint,changed.fingerprint);

  // JSDoc and string examples are not executable imports; do not resolve them.
  const examples='/** @type {import("./old-path.js").Type} */\nexport const sample = "from \'./example.js\'";\n';
  await writeFile(path.join(root,"component.js"),examples);
  plan.operationInventory.sourceDigest=`sha256:${createHash("sha256").update(examples).digest("hex")}`;
  await writeFile(path.join(root,packageRoot,"tests/qualification.json"),JSON.stringify(plan));
  assert.deepEqual((await qualificationContext(app.id,root)).findings,[]);

  // A genuine missing import must fail closed with a source finding, not abort
  // a caller's multi-app inventory or manufacture a partial fingerprint.
  const imported='export { value } from "./dependency.js";\nexport async function load() { return import("./dynamic.js"); }\n';
  await writeFile(path.join(root,"component.js"),imported);
  plan.operationInventory.sourceDigest=`sha256:${createHash("sha256").update(imported).digest("hex")}`;
  await writeFile(path.join(root,packageRoot,"tests/qualification.json"),JSON.stringify(plan));
  const missing=await qualificationContext(app.id,root);
  assert.equal(missing.fingerprint,null);
  assert.ok(missing.findings.some(finding=>finding.includes("Qualification source invalid: dependency.js:")));
  assert.ok(missing.findings.some(finding=>finding.includes("Qualification source invalid: dynamic.js:")));
  await writeFile(path.join(root,"dependency.js"),'export const value=1;\n');
  await writeFile(path.join(root,"dynamic.js"),'throw new Error("never execute during fingerprinting");\n');
  const linked=await qualificationContext(app.id,root);
  assert.deepEqual(linked.findings,[]);
  await writeFile(path.join(root,"dependency.js"),'export const value=2;\n');
  assert.notEqual((await qualificationContext(app.id,root)).fingerprint,linked.fingerprint);
  await writeFile(path.join(root,"dynamic.js"),'export const updated=true;\n');
  assert.notEqual((await qualificationContext(app.id,root)).fingerprint,linked.fingerprint);
});
// The hand-over tool isn't in the public source; there this test has nothing to run.
test("handoff boundary rejects completion without a passing gate and limits worker reservations", { skip: !existsSync(path.join(ROOT, "scripts/agent-handoff.mjs")) && "scripts/agent-handoff.mjs isn't in this source" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "app-qualification-handoff-"));
  const exec = promisify(execFile);
  const env = { ...process.env, APPMAGE_HANDOFF_ROOT: directory };
  delete env.NODE_TEST_CONTEXT;
  const missingAppId = "org.appmage.UnqualifiedFixture";
  const request = { schemaVersion: 1, id: "TEST", parentTask: "TASK-241", worker: "gemini", instance: "laptop", selfServiceInstance: true, apps: [{ appId: missingAppId }] };
  const response = { schemaVersion: 1, requestId: "TEST", worker: "gemini", status: "ready-for-review", changedFiles: [], checks: [], remainingGaps: [], bugs: [] };
  const run = (...args) => exec(process.execPath, [path.join(directory, "scripts/agent-handoff.mjs"), ...args], { env });
  try {
    // Run unchanged production tooling in an isolated repository, not against
    // a real app whose qualification may legitimately improve during migration.
    await mkdir(path.join(directory, "scripts"));
    for (const name of ["agent-handoff.mjs", "qualify-app.mjs", "check-agent-app-coverage.mjs"]) await writeFile(path.join(directory, "scripts", name), await readFile(path.join(ROOT, "scripts", name)));
    await mkdir(path.join(directory,"scripts/lib"));
    for (const name of ["app-qualification-plan.mjs", "agent-catalogue-sources.mjs", "asked-and-closed-jobs.mjs", "closed-for.mjs"]) await writeFile(path.join(directory,"scripts/lib",name),await readFile(path.join(ROOT,"scripts/lib",name)));
    await mkdir(path.join(directory, "project/agent-contracts/generated"), { recursive: true });
    await writeFile(path.join(directory, "mkosi.version"), "0.0.1\n");
    await writeFile(path.join(directory, "component.js"), "export class Fixture {}\n");
    await writeFile(path.join(directory, "guidance.json"), JSON.stringify({ appId: missingAppId }));
    await writeAgentSourcesFixture(directory,{apps:{ apps: [{ id: missingAppId, component: { source: "component.js" }, guidanceSource: "guidance.json" }] }});
    await mkdir(path.join(directory, "requests"));
    await writeFile(path.join(directory, "requests/TEST.json"), JSON.stringify(request));
    const reportPath = path.join(directory, "report.json");
    await writeFile(reportPath, JSON.stringify(response));
    await assert.rejects(run("report", reportPath), /Completion requires completedApps/u);
    await writeFile(reportPath, JSON.stringify({ ...response, completedApps: [missingAppId] }));
    await assert.rejects(run("report", reportPath), /Qualification failed/u);
    await writeFile(path.join(directory, "responses/TEST.json"), JSON.stringify({ ...response, completedApps: [missingAppId] })).catch(async error => {
      if (error.code !== "ENOENT") throw error;
      await mkdir(path.join(directory, "responses"));
      await writeFile(path.join(directory, "responses/TEST.json"), JSON.stringify({ ...response, completedApps: [missingAppId] }));
    });
    await assert.rejects(run("notify", "codex", "gemini", "TEST", "review-ready", "done"), /qualification failed/u);
    await writeFile(reportPath, JSON.stringify({ ...response, status: "blocked" }));
    assert.ok((await run("report", reportPath)).stdout.includes("blocked"), "Failure reports remain possible");
    await assert.rejects(run("reserve", "default", "TEST", "gemini", "sync"), /outside assigned/u);
    await assert.rejects(run("reserve", "laptop", "TEST", "gemini", "reboot"), /outside assigned/u);
    assert.ok((await run("reserve", "laptop", "TEST", "gemini", "sync")).stdout.includes("reserved"));
    await assert.rejects(run("reserve", "laptop", "TEST", "gemini", "test"), /no automatic stealing/u);
    await run("release", "laptop", "TEST", "gemini");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
