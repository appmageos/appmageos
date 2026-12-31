import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { auditApp } from "../../../../../scripts/check-agent-app-coverage.mjs";
import { askedProblems, closedProblems } from "../../../../../scripts/lib/asked-and-closed-jobs.mjs";
import {readQualificationPlan} from "../../../../../scripts/lib/app-qualification-plan.mjs";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const repositoryRoot = new URL("../../../../../", import.meta.url);

const digest = text => `sha256:${createHash("sha256").update(text).digest("hex")}`;

test("an app cannot qualify from one job while another semantic capability is unreviewed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-app-coverage-test-"));
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "tests"));
  const componentSource = "export class Example {}\n";
  await writeFile(path.join(root, "src", "Example.js"), componentSource);
  await writeFile(path.join(root, "src", "Example.agent.json"), "{}\n");
  await writeFile(path.join(root, "tests", "example.test.js"), "// installed scenario\n");
  const app = {
    id: "org.appmage.Example",
    component: { source: "src/Example.js" },
    guidanceSource: "src/Example.agent.json",
    commands: [{ id: "example.open" }, { id: "example.close" }],
    controls: [],
    guidance: {
      appId: "org.appmage.Example",
      operationInventory: {
        status: "reviewed",
        scope: "all-user-visible-jobs",
        sourceDigest: digest(componentSource),
        reviewedSources: [],
        unsupportedJobs: [],
        jobs: [{
          id: "example.open-job", summary: "Open an example", permission: "read",
          execution: { kind: "semantic-command", reference: "example.open" },
          verification: { kind: "semantic-state", reference: "example.open" },
          test: "tests/example.test.js"
        }]
      }
    }
  };
  const contracts = { cli: { commands: [] }, rpc: { methods: [] }, ui: { batches: [] } };
  const options = { repositoryRoot: root, requireTracked: false, phase: "prebuild" };
  let audit = await auditApp(app, contracts, options);
  assert.ok(audit.findings.includes("unreviewed semantic capability: example.close"));
  app.guidance.operationInventory.unsupportedJobs.push({
    id: "example.close-unsupported", summary: "Close an example", reason: "No verified close path yet",
    semanticCapability: "example.close"
  });
  audit = await auditApp(app, contracts, options);
  assert.ok(audit.findings.includes("example.close-unsupported: unsupported user job blocks release qualification"));
  app.guidance.operationInventory.unsupportedJobs[0].nonJobCapability = true;
  audit = await auditApp(app, contracts, options);
  assert.ok(audit.findings.includes("example.close-unsupported: only generic app.menu.invoke may be a non-job capability"));
  app.guidance.operationInventory.unsupportedJobs = [];
  app.guidance.operationInventory.jobs.push({
    id: "example.close-job", summary: "Close an example", permission: "read",
    execution: { kind: "semantic-command", reference: "example.close" },
    verification: { kind: "semantic-state", reference: "example.close" },
    test: "tests/example.test.js"
  });
  audit = await auditApp(app, contracts, options);
  assert.deepEqual(audit.findings, []);
  delete app.guidance.operationInventory.scope;
  audit = await auditApp(app, contracts, options);
  assert.ok(audit.findings.includes("operation inventory does not claim exhaustive user-visible scope"));
});

test("Calculator test inventory stays outside Markdown and runtime capability shards", async () => {
  const read = relative => readFile(new URL(relative, repositoryRoot), "utf8");
  const apps = (await agentSource("apps"));
  const contracts = {};
  for (const kind of ["cli", "rpc", "ui"]) contracts[kind] = (await agentSource(kind));
  const app = apps.apps.find(item => item.id === "org.appmage.Calculator");
  assert.equal(app.coverage.operationInventory, "not-reviewed", "runtime discovery does not promote private test inventory");
  assert.equal(app.guidance, null);
  const loaded=await readQualificationPlan(new URL("../../../../../",import.meta.url),app);
  assert.deepEqual(loaded.findings,[]);
  assert.equal(loaded.authored.operationInventory.jobs.length, 11);
  const audit = await auditApp(app, contracts, { phase: "prebuild" });
  assert.deepEqual(audit.findings, []);
  assert.equal(audit.reviewedJobs, 11);
});

test("Terminal's package-owned review does not substitute for installed-image proof", async () => {
  const read = relative => readFile(new URL(relative, repositoryRoot), "utf8");
  const apps = (await agentSource("apps"));
  const contracts = {};
  for (const kind of ["cli", "rpc", "ui"]) contracts[kind] = (await agentSource(kind));
  const app = apps.apps.find(item => item.id === "org.appmage.Terminal");
  assert.equal(app.guidance, null);
  assert.equal(app.coverage.operationInventory, "not-reviewed");
  const loaded = await readQualificationPlan(repositoryRoot, app);
  assert.deepEqual(loaded.findings, []);
  const review = loaded.authored;
  const audit = await auditApp(app, contracts);
  assert.equal(audit.reviewedJobs,review.operationInventory.jobs.length);
  assert.ok(audit.findings.some(item=>/installed|stale|unreviewed/u.test(item)), "review metadata alone is not executed image evidence");
});

test("a migrated app without a plan cannot inherit obsolete partial qualification from old AI JSON", async () => {
  const read = relative => readFile(new URL(relative, repositoryRoot), "utf8");
  const apps = (await agentSource("apps"));
  const contracts = {};
  for (const kind of ["cli", "rpc", "ui"]) contracts[kind] = (await agentSource(kind));
  const printQueue = apps.apps.find(item => item.id === "org.appmage.PrintQueue");
  assert.equal(printQueue.guidance, null);
  // The same app from a package that has no plan, with the inventory an old AI file would have brought along.
  const app = { ...printQueue, package: { ...printQueue.package, name: "no-such-package" },
    guidance: { appId: printQueue.id, operationInventory: { status: "reviewed", jobs: [{ id: "old-job" }] } } };
  const audit = await auditApp(app, contracts, { phase: "prebuild", requireTracked: false });
  assert.equal(audit.reviewedJobs, 0);
  assert.ok(audit.findings.some(item=>item.startsWith("Qualification plan missing:")));
  assert.ok(audit.findings.includes("operation inventory missing"));
});

test("Open With cancellation has its actual external window observer in generated ownership", async () => {
  const read = relative => readFile(new URL(relative, repositoryRoot), "utf8");
  const apps = (await agentSource("apps"));
  const contracts = {};
  for (const kind of ["cli", "rpc", "ui"]) contracts[kind] = (await agentSource(kind));
  const app = apps.apps.find(item => item.id === "org.appmage.OpenWith");
  assert.ok(app.rpc.includes("DesktopWindowRpc.listWindows"));
  const method = contracts.rpc.methods.find(item => item.id === "DesktopWindowRpc.listWindows");
  assert.ok(method.ownerApps.includes(app.id));
  assert.deepEqual((await auditApp(app, contracts, { phase: "prebuild" })).findings, []);
});

test("a closed method is no job of the Assistant only for the reason its own declaration gives", () => {
  const methods = [{ id: "ARpc.answer", agent: false, closed: "question" }, { id: "ARpc.key", agent: false, closed: "secret" }, { id: "ARpc.shut", agent: false }, { id: "ARpc.open" }];
  const entry = { id: "a.answer", closed: "question", methods: ["ARpc.answer"], reason: "It is the answer to a question the person was asked." };
  assert.deepEqual(closedProblems(entry, methods), []);
  for (const wrong of [{ closed: "inner" }, { closed: "whatever" }, { methods: [] }, { methods: undefined }, { methods: ["ARpc.key"] }, { methods: ["ARpc.shut"] }, { methods: ["ARpc.open"] }, { methods: ["ARpc.gone"] }, { reason: "closed" }]) {
    assert.ok(closedProblems({ ...entry, ...wrong }, methods).length, JSON.stringify(wrong));
  }
});

test("a job that asks a person is covered when its operation really does, and says so", () => {
  const job = { id: "a.erase", execution: { kind: "rpc", reference: "ARpc.erase" } };
  assert.equal(askedProblems(job, { asksPerson: true }).length, 1, "it has to be said, so that the card is tested");
  assert.deepEqual(askedProblems({ ...job, asksPerson: true }, { asksPerson: true }), []);
  assert.deepEqual(askedProblems(job, { asksPerson: true, asksPersonWhen: true }), [], "only with some inputs");
  assert.equal(askedProblems({ ...job, asksPerson: true }, {}).length, 1, "nobody is asked");
  const line = { id: "a.approve", execution: { kind: "command", reference: "a approve" }, asksPerson: "ARpc.approve" };
  assert.deepEqual(askedProblems(line, {}, [{ id: "ARpc.approve", asksPerson: true }]), []);
  assert.equal(askedProblems(line, {}, [{ id: "ARpc.approve" }]).length, 1);
  assert.deepEqual(askedProblems({ id: "a.read" }, {}), []);
});
