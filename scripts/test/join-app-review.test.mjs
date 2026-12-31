import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { joinReviewParts, joinedReview } from "../join-app-review.mjs";

const APP = "org.appmage.Fixture", A = `sha256:${"a".repeat(64)}`, B = `sha256:${"b".repeat(64)}`;
const part = (name, more = {}) => ({ schemaVersion: 1, appId: APP, part: name, reviewedSources: [], jobs: [], unsupportedJobs: [], ...more });
const frame = (parts, more = {}) => part("shell", { sourceDigest: A, parts, ...more });

test("the parts give one plan: every job once, without the reviewer's page note", () => {
  const { plan, problems, missing } = joinReviewParts(APP, [
    part("A", { jobs: [{ id: "one", page: "sound", summary: "One" }], reviewedSources: [{ path: "z.js", digest: A }, { path: "shared.js", digest: B }] }),
    frame(["shell", "A"], { jobs: [{ id: "two", summary: "Two" }], reviewedSources: [{ path: "shared.js", digest: B }], checks: [{ id: "one", jobs: ["one"] }] })
  ]);
  assert.deepEqual([problems, missing], [[], []]);
  assert.equal(plan.operationInventory.status, "reviewed");
  assert.equal(plan.operationInventory.sourceDigest, A);
  assert.deepEqual(plan.operationInventory.jobs, [{ id: "one", summary: "One" }, { id: "two", summary: "Two" }]);
  assert.deepEqual(plan.operationInventory.reviewedSources.map((source) => source.path), ["shared.js", "z.js"]);
  assert.deepEqual(plan.qualification.checks.map((check) => check.id), ["one"]);
});

test("a missing part leaves the review partial, and what only the person may do stays open", () => {
  const { plan, missing } = joinReviewParts(APP, [frame(["shell", "A"], { personOnly: [{ id: "keep", page: "display", summary: "Keep?", reason: "Somebody must see it." }] })]);
  assert.deepEqual(missing, ["A"]);
  assert.equal(plan.operationInventory.status, "partial");
  assert.deepEqual(plan.operationInventory.unsupportedJobs, [{ id: "keep", summary: "Keep?", reason: "Somebody must see it." }]);
});

test("clashes between the parts are named", () => {
  const says = (...parts) => joinReviewParts(APP, parts).problems.join("\n");
  assert.match(says(frame(["shell", "A"], { jobs: [{ id: "one" }] }), part("A", { unsupportedJobs: [{ id: "one" }] })), /job one is in parts shell and A/u);
  assert.match(says(frame(["shell", "A"], { reviewedSources: [{ path: "x.js", digest: A }] }), part("A", { reviewedSources: [{ path: "x.js", digest: B }] })), /x\.js was read in two versions/u);
  assert.match(says(frame(["shell"]), part("Q")), /Part Q is not named/u);
  assert.match(says(part("A")), /Exactly one part/u);
  assert.match(says(frame(["shell"], { appId: "org.appmage.Other" })), /appId must be/u);
  assert.match(says(frame(["shell"], { jobs: {} })), /jobs must be a list/u);
});

test("the parts are read from the app's tests folder", async (t) => {
  const tests = await mkdtemp(path.join(os.tmpdir(), "review-parts-"));
  t.after(() => rm(tests, { recursive: true }));
  await assert.rejects(joinedReview(APP, tests), /no review parts/u);
  await mkdir(path.join(tests, "qualification"));
  await writeFile(path.join(tests, "qualification/shell.json"), JSON.stringify(frame(["shell"], { jobs: [{ id: "one" }] })));
  const { text, problems } = await joinedReview(APP, tests);
  assert.deepEqual(problems, []);
  assert.equal(JSON.parse(text).operationInventory.jobs.length, 1);
});
