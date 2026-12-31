import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { auditApps } from "../check-agent-app-coverage.mjs";
import { draftJob, openFields, withDrafts } from "../draft-app-review.mjs";

const app = { id: "org.appmage.Files", commands: [
  { id: "files.entry.rename", kind: "feature-command", description: "Rename one entry", risk: "local-write", verification: true },
  { id: "files.share", kind: "feature-command", description: "Send it", risk: "outward", verification: false },
  { id: "app.state.read", kind: "feature-query" }, { id: "app.menu.invoke", kind: "live-menu-fallback" }], controls: [] };
const facts = { tests: new Map([["a.test.js", 'run("files.entry.rename")'], ["b.test.js", "files.entry.rename-all files.entry.renamed"]]), sources: [], component: "sha256:x" };

test("a draft holds what the code says and leaves every judgement open", () => {
  const rename = draftJob(app, { ...app.commands[0], how: "semantic-command" }, facts.tests);
  assert.deepEqual(rename.testsNamingIt, ["a.test.js"], "only the exact name counts");
  assert.equal(rename.permission, "local-write");
  assert.deepEqual(openFields(rename), ["test"], "a test that names it is not yet a test that proves it");
  assert.deepEqual(openFields(draftJob(app, { ...app.commands[1], how: "semantic-command" }, facts.tests)), ["verification", "permission", "test"]);
});

test("a draft never changes what somebody wrote", () => {
  const written = { schemaVersion: 1, appId: app.id, operationInventory: { status: "pending", scope: "all-user-visible-jobs", sourceDigest: "sha256:old", reviewedSources: [{ path: "a.js", digest: "sha256:old" }],
    jobs: [{ id: "rename", execution: { kind: "semantic-command", reference: "files.entry.rename" }, test: "t.js" }], unsupportedJobs: [] } };
  const before = structuredClone(written);
  const { plan, added } = withDrafts(app, written, facts);
  assert.deepEqual(written, before);
  assert.deepEqual(plan.operationInventory.jobs[0], before.operationInventory.jobs[0]);
  assert.equal(plan.operationInventory.sourceDigest, "sha256:old"); assert.equal(plan.operationInventory.status, "pending");
  assert.deepEqual(added.map((job) => job.id), ["share"]);
  assert.equal(withDrafts(app, plan, facts).added.length, 0, "a second run adds nothing");
});

test("a new file starts as a draft, which is not a review", () => {
  const { plan } = withDrafts(app, null, facts);
  assert.equal(plan.operationInventory.status, "draft");
  assert.deepEqual(plan.operationInventory.unsupportedJobs.map((job) => job.semanticCapability), ["app.menu.invoke"]);
});

test("the coverage check takes the release from the version file", async () => {
  const version = (await readFile(new URL("../../mkosi.version", import.meta.url), "utf8")).trim();
  assert.equal((await auditApps([{ id: "x" }], {}, { phase: "prebuild" })).release, version);
});
