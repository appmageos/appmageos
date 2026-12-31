// What a person does with their own store apps after publishing, each to the end against a stand-in portal: the call the
// store gets, and what the answer means. Nothing here reaches a real store.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppStoreService from "../src/server/services/AppStoreService.js";
import AppCenterService from "../src/server/services/AppCenterService.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("picture")]);

async function harness(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "store-everyday-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projectRoot = path.join(home, "project"), folder = path.join(projectRoot, "creation");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "app.json"), JSON.stringify({ schemaVersion: 1, id: "local.me.Water", kind: "web", name: "Water", url: "https://water.example.org/", permissions: [] }));
  await writeFile(path.join(folder, "creation.json"), JSON.stringify({ kind: "app", id: "local.me.Water", name: "Water", request: "Count my glasses of water" }));
  const calls = [], answers = {};
  const store = new AppStoreService({ getService: async () => null });
  store.status = async () => ({ signedIn: true });
  store.projectOf = async () => "water";
  store.portal = () => ({ rpc: async (method, params) => { calls.push([method, params]); return answers[method]; } });
  store.creations = async () => ({ creationFolder: async () => ({ projectId: "water", projectRoot, folder }), home: () => home });
  return { store, calls, answers, home };
}

test("withdraw, appeal and reading a submission name the submission and report what the store says of it", async t => {
  const { store, calls, answers } = await harness(t);
  answers["StoreRpc.withdraw"] = { submissionId: "s1", appId: "local.me.Water", status: "withdrawn" };
  assert.equal((await store.withdraw({ submissionId: "s1" })).verified, true);
  answers["StoreRpc.withdraw"] = { submissionId: "s1", appId: "local.me.Water", status: "published" };
  assert.equal((await store.withdraw({ submissionId: "s1" })).verified, false, "too late: it is live");
  answers["StoreRpc.appeal"] = { submissionId: "s1", appId: "local.me.Water", status: "submitted", appeal: { message: "It only reads its own notes." } };
  assert.equal((await store.appeal({ submissionId: "s1", message: "It only reads its own notes." })).verified, true);
  answers["StoreRpc.getSubmission"] = { submissionId: "s1", appId: "local.me.Water", version: "1.0.1", status: "in-review", history: [{ status: "submitted", at: "2026-12-20T10:00:00.000Z" }] };
  const read = await store.submission({ submissionId: "s1" });
  assert.equal(read.submission.status, "in-review");
  assert.equal(read.submission.history.length, 1);
  assert.deepEqual(calls.map(([method]) => method), ["StoreRpc.withdraw", "StoreRpc.withdraw", "StoreRpc.appeal", "StoreRpc.getSubmission"]);
  assert.ok(calls.every(([, params]) => params.submissionId === "s1"));
});

test("reviews: read those of your apps, reply, take the reply back, rate an app, report one", async t => {
  const { store, calls, answers } = await harness(t);
  answers["StoreRpc.listReviewsForMyApps"] = [{ reviewId: "r1", appId: "local.me.Water", rating: 4 }];
  assert.equal((await store.myReviews()).reviews[0].reviewId, "r1");
  answers["StoreRpc.replyToReview"] = { reviewId: "r1", reply: { text: "Thanks" } };
  assert.equal((await store.reply({ reviewId: "r1", text: "Thanks" })).verified, true);
  assert.equal((await store.reply({ reviewId: "r1", text: "" })).verified, false, "the reply is still there");
  answers["StoreRpc.replyToReview"] = { reviewId: "r1" };
  assert.equal((await store.reply({ reviewId: "r1", text: "" })).verified, true);
  answers["StoreRpc.submitReview"] = { reviewId: "r2" };
  assert.equal((await store.review({ appId: "local.other.Tea", rating: 5 })).verified, true);
  assert.deepEqual(calls.at(-1), ["StoreRpc.submitReview", { appId: "local.other.Tea", rating: 5 }]);
  answers["StoreRpc.report"] = null;
  assert.equal((await store.report({ kind: "app", targetId: "local.other.Tea", reason: "It shows adverts" })).verified, false);
  answers["StoreRpc.report"] = { reportId: "p1" };
  assert.equal((await store.report({ kind: "app", targetId: "local.other.Tea", reason: "It shows adverts" })).verified, true);
});

test("the listing: a picture added from the home folder is what the store gets, and no picture is no update", async t => {
  const { store, calls, answers, home } = await harness(t);
  answers["StoreRpc.updateListing"] = { appId: "local.me.Water" };
  await assert.rejects(store.updateListing({ project: "water" }), error => error.code === "SCREENSHOTS_MISSING");
  await writeFile(path.join(home, "note.txt"), "no picture");
  await assert.rejects(store.addScreenshot({ project: "water", file: path.join(home, "note.txt") }));
  await writeFile(path.join(home, "water.png"), PNG);
  assert.equal((await store.addScreenshot({ project: "water", file: path.join(home, "water.png") })).total, 1);
  assert.equal((await store.updateListing({ project: "water", description: "Counts glasses" })).ok, true);
  assert.deepEqual(calls, [["StoreRpc.updateListing", { appId: "local.me.Water", screenshots: [PNG.toString("base64")], description: "Counts glasses" }]]);
  await store.removeScreenshot({ project: "water", index: 1 });
  assert.deepEqual(await store.listingFiles(path.join(home, "project")), []);
});

test("words changed in the store stay for the next version, until the creation gets new ones of its own", async t => {
  const { store, answers, home } = await harness(t);
  answers["StoreRpc.updateListing"] = { appId: "local.me.Water" };
  store.dataHome = async () => path.join(home, "data");
  answers["StoreRpc.listMyApps"] = answers["StoreRpc.listSubmissions"] = [];
  const next = async () => (await store.prepare({ project: "water" })).description;
  const before = await next();
  await store.updateListing({ project: "water", description: "Counts glasses, with a new sentence" });
  assert.equal(await next(), "Counts glasses, with a new sentence");
  const { folder } = await (await store.creations()).creationFolder("water");
  const file = path.join(folder, "creation.json"), creation = JSON.parse(await readFile(file, "utf8"));
  assert.ok((await store.listingFiles(path.join(home, "project"))).length === 0, "the words are no picture");
  assert.notEqual(before, "Counts glasses, with a new sentence");
  await writeFile(file, JSON.stringify({ ...creation, description: "Counts cups" }));
  assert.equal(await next(), "Counts cups");
});

test("a repository on another computer needs https; one on this computer may use http or a folder", async () => {
  const center = Object.create(AppCenterService.prototype), added = [];
  const source = { addRepository: async repository => { added.push(repository.url); }, repositories: () => [] };
  center.repositorySource = () => source;
  center.changeRepository = async (_source, change) => change();
  for (const url of ["http://example.invalid/repo", "http://192.168.1.5/repo", "http://localhost.example.invalid/", "ftp://example.invalid/", "https://name:word@example.invalid/"]) {
    await assert.rejects(center.addRepository({ provider: "flatpak", id: "mine", url }), error => error.code === "INVALID_COMMAND_INPUT", url);
  }
  const good = ["https://example.invalid/repo", "http://127.0.0.1:8080/repo", "http://[::1]/repo", "http://localhost/repo", "file:///srv/repo"];
  for (const url of good) await center.addRepository({ provider: "flatpak", id: "mine", url });
  assert.deepEqual(added, good);
});

test("the question to the person names every permission the Assistant says yes to", async () => {
  const { plainAction } = await import("../src/server/ai/tools/ActionDescription.js");
  for (const method of ["AppStoreRpc.update", "AppStoreRpc.install", "CreationRpc.installApp", "CreationRpc.updateApp"]) {
    const card = plainAction({ op: { id: `rpc:${method}`, method, params: { appId: "local.me.Water", acceptPermissions: ["camera", "location"] } }, entry: { description: "Update a store app." } });
    assert.match(card, /accept permissions: "camera", "location"/u);
  }
});

test("a yes can name as many permissions as a manifest may ask for; a question that shortens the list shows all of it below", async () => {
  const { AgreedPermissions } = await import("../src/server/creations/AgreedPermissions.js");
  const { plainAction, showsAll } = await import("../src/server/ai/tools/ActionDescription.js");
  const acceptPermissions = Array.from({ length: 70 }, (_, i) => `network:${"sub.".repeat(48)}h${i}.example.org`.slice(0, 208) + i);
  assert.deepEqual(AgreedPermissions.parse(acceptPermissions), acceptPermissions);
  const card = plainAction({ op: { id: "rpc:AppStoreRpc.update", method: "AppStoreRpc.update", params: { appId: "local.me.Water", acceptPermissions } }, entry: { description: "Update a store app." } });
  assert.match(card, / more\)/u);
  assert.equal(showsAll("os_rpc_call", card), false);
});

test("the details of an installed store app keep the store's text, rating, pictures and newer version", async () => {
  const { StoreSource } = await import("../src/server/services/app-center/StoreSource.js");
  const app = { id: "local.other.Tea", kind: "app", name: "Tea", description: "Counts cups", category: "utilities", screenshots: ["https://store.example/1.jpg"], installed: true, installedVersion: "1.0.0", updateAvailable: true,
    latest: { version: "1.0.1", permissions: ["notifications"] }, publisher: { name: "Asha" } };
  const center = Object.create(AppCenterService.prototype);
  center.appServer = { getService: async () => ({ details: async () => ({ app, rating: { count: 2, average: 4.5 }, reviews: [{ reviewId: "r1" }] }), installed: async () => ({ [app.id]: { kind: "app", name: "Tea", version: "1.0.0", keyId: "k" } }) }) };
  const source = Object.create(StoreSource.prototype);
  source.center = center;
  Object.defineProperty(center, "providers", { value: { get: () => source } });
  const shown = await center.getAppDetails("store", app.id);
  assert.deepEqual([shown.installed, shown.version, shown.latestVersion, shown.updateAvailable], [true, "1.0.0", "1.0.1", true]);
  assert.deepEqual([shown.description, shown.rating.count, shown.screenshots.length, shown.permissions], ["Counts cups", 2, 1, ["notifications"]]);
});
