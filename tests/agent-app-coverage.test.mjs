import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditApp, auditApps } from "../scripts/check-agent-app-coverage.mjs";

const VERSION = readFileSync(new URL("../mkosi.version", import.meta.url), "utf8").trim();

const digest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-app-coverage-test-"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "tests"));
  await mkdir(path.join(root, "dist/public/agent-control-evidence"), { recursive: true });
  const component = "src/Demo.js";
  const guidancePath = "src/Demo.agent.json";
  const testPath = "tests/demo.test.js";
  const evidencePath = "dist/public/agent-control-evidence/demo.json";
  const imagePath = "dist/public/demo.img.xz";
  await writeFile(path.join(root, component), "export class Demo {}\n");
  await writeFile(path.join(root, testPath), "// Synthetic tested operation\n");
  await writeFile(path.join(root, imagePath), "release image");
  const method = { id: "DemoRpc.getState", description: "Read state", ownerApps: ["org.appmage.Demo"] };
  const contracts = { cli: { commands: [] }, rpc: { methods: [method] }, ui: { batches: [] } };
  const operation = {
    id: "demo.read-state", summary: "Read the current state", permission: "read",
    execution: { kind: "rpc", reference: method.id }, verification: { kind: "rpc", reference: method.id },
    test: testPath, releaseImage: evidencePath
  };
  const guidance = { appId: "org.appmage.Demo", operationInventory: {
    status: "reviewed", scope:"all-user-visible-jobs", reviewedSources:[], unsupportedJobs:[], sourceDigest: digest(await readFile(path.join(root, component))), jobs: [operation]
  } };
  await writeFile(path.join(root, guidancePath), JSON.stringify(guidance));
  const result = {
    schemaVersion: 1, release: VERSION, appId: guidance.appId, jobId: operation.id,
    status: "passed", imageDigest: digest("release image"), permission: "read",
    execution: operation.execution,
    verification: { ...operation.verification, passed: true, evidenceDigest: digest("observed post-state") },
    evidenceDigests: {
      component: guidance.operationInventory.sourceDigest,
      guidance: digest(await readFile(path.join(root, guidancePath))),
      test: digest(await readFile(path.join(root, testPath))),
      execution: digest(JSON.stringify(method)), verification: digest(JSON.stringify(method))
    }
  };
  await writeFile(path.join(root, evidencePath), JSON.stringify(result));
  const app = { id: guidance.appId, component: { source: component }, guidance, guidanceSource: guidancePath, commands: [], controls: [], rpc: [method.id] };
  return { root, app, contracts, component, guidancePath, evidencePath, imagePath, result };
}

test("reviewed app job qualifies only with exact contract, source, test and passed image evidence", async () => {
  const { root, app, contracts } = await fixture();
  const report = await auditApps([app], contracts, { repositoryRoot: root, requireTracked: false });
  assert.equal(report.totalApps, 1);
  assert.equal(report.qualifiedApps, 1);
  assert.deepEqual(report.apps[0].findings, []);
});

test("component change, stale evidence and absent contracts fail qualification", async () => {
  const { root, app, contracts, component, evidencePath, result } = await fixture();
  await writeFile(path.join(root, component), "export class Demo { changed = true; }\n");
  assert.match((await auditApp(app, contracts, { repositoryRoot: root, requireTracked: false })).findings.join(" "), /source review is stale/u);
  const contractDrift = { ...contracts, rpc: { methods: [] } };
  assert.match((await auditApp(app, contractDrift, { repositoryRoot: root, requireTracked: false })).findings.join(" "), /exact generated contract/u);
  await writeFile(path.join(root, evidencePath), JSON.stringify({ ...result, verification: { ...result.verification, passed: false } }));
  assert.match((await auditApp(app, contracts, { repositoryRoot: root, requireTracked: false })).findings.join(" "), /verification\/permission evidence invalid/u);
});

test("missing operation inventory and duplicate app IDs cannot masquerade as coverage", async () => {
  const { root, app, contracts } = await fixture();
  await writeFile(path.join(root,app.guidanceSource),JSON.stringify({appId:app.id}));
  const missing = await auditApp({ ...app, guidance: { appId: app.id } }, contracts, { repositoryRoot: root, requireTracked: false });
  assert.match(missing.findings.join(" "), /operation inventory missing/u);
  await assert.rejects(auditApps([app, app], contracts, { repositoryRoot: root, requireTracked: false }), /duplicate app IDs/u);
  await assert.rejects(auditApps([], contracts), /nonempty authoritative application registry/u);
});

test("a global Commander command does not imply control of an unrelated app", async () => {
  const { root, app, contracts } = await fixture();
  const command = { path: "app list", description: "List apps" };
  contracts.cli.commands.push(command);
  app.guidance.operationInventory.jobs[0].execution = { kind: "command", reference: command.path };
  const options = { repositoryRoot: root, requireTracked: false };
  assert.match((await auditApp(app, contracts, options)).findings.join(" "), /execution must resolve to an exact generated contract/u);
  app.commandCategories = ["app"];
  assert.doesNotMatch((await auditApp(app, contracts, options)).findings.join(" "), /execution must resolve to an exact generated contract/u);
  app.commandCategories = ["calendar"];
  assert.match((await auditApp(app, contracts, options)).findings.join(" "), /execution must resolve to an exact generated contract/u);
});

test("an RPC must be owned by the app in both RPC and application contracts", async () => {
  const { root, app, contracts } = await fixture();
  const options = { repositoryRoot: root, requireTracked: false };
  app.rpc = [];
  assert.match((await auditApp(app, contracts, options)).findings.join(" "), /exact generated contract/u);
  app.rpc = ["DemoRpc.getState"];
  contracts.rpc.methods[0].ownerApps = ["org.appmage.Other"];
  assert.match((await auditApp(app, contracts, options)).findings.join(" "), /exact generated contract/u);
});

test("prebuild review does not demand future evidence; installed result binds actual image", async () => {
  const { root, app, contracts, evidencePath, imagePath, result } = await fixture();
  const options = { repositoryRoot: root, requireTracked: false };
  await writeFile(path.join(root, evidencePath), JSON.stringify({ ...result, status: "failed" }));
  assert.deepEqual((await auditApp(app, contracts, { ...options, phase: "prebuild" })).findings, []);
  assert.match((await auditApp(app, contracts, { ...options, imageDigest: digest("release image") })).findings.join(" "), /installed-image result identity\/status invalid/u);
  await writeFile(path.join(root, evidencePath), JSON.stringify(result));
  assert.deepEqual((await auditApp(app, contracts, { ...options, imageDigest: digest("release image") })).findings, []);
  await writeFile(path.join(root, imagePath), "different release image");
  assert.match((await auditApp(app, contracts, { ...options, imageDigest: digest("different release image") })).findings.join(" "), /does not match the actual release image/u);
});

test("package review uses separate Markdown and test plan, and image evidence binds both",async()=>{
  const {root,app,contracts,evidencePath,result}=await fixture();
  const packageRoot="subsystems/web-runtime/apps/demo";
  const planSource=`${packageRoot}/tests/qualification.json`;
  const docsSource=`${packageRoot}/docs/index.md`;
  await mkdir(path.join(root,packageRoot,"tests"),{recursive:true});
  await mkdir(path.join(root,packageRoot,"docs"));
  const plan={schemaVersion:1,appId:app.id,operationInventory:app.guidance.operationInventory};
  await writeFile(path.join(root,planSource),JSON.stringify(plan));
  await writeFile(path.join(root,docsSource),"# Human and agent guide\n");
  app.package={name:"demo"};app.guidance=null;app.guidanceSource=docsSource;app.docs={source:docsSource,format:"markdown"};
  const options={repositoryRoot:root,requireTracked:false};
  assert.deepEqual((await auditApp(app,contracts,{...options,phase:"prebuild"})).findings,[]);
  const evidence={...result,evidenceDigests:{...result.evidenceDigests,
    guidance:digest(await readFile(path.join(root,docsSource))),plan:digest(await readFile(path.join(root,planSource)))}};
  await writeFile(path.join(root,evidencePath),JSON.stringify(evidence));
  assert.deepEqual((await auditApp(app,contracts,options)).findings,[]);
  plan.operationInventory.jobs[0].summary="Changed reviewed outcome";
  await writeFile(path.join(root,planSource),JSON.stringify(plan));
  assert.match((await auditApp(app,contracts,options)).findings.join(" "),/stale against qualification plan/u);
});
