// A power cut can lose an installed image's fs-verity data: the kernel then refuses to open it.
// The app must say so in plain words, be repaired by installing it again, and keep its data.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPackage, findMkfs } from "../src/server/creations/AppImage.js";
import { appDataFolder, installPackageFile } from "../src/server/creations/AppPackages.js";
import { publishToRepo, updateFromRepo } from "../src/server/creations/AppUpdates.js";
import { fsverityDigestOfFile, kernelVerity } from "../src/server/creations/FsVerity.js";
import { damagedAppNotice, notifyDamagedApp } from "../src/server/desktop/DamagedAppNotice.js";

const skip = await findMkfs().then(() => false, () => "mkfs.erofs (erofs-utils) is not installed");
const ID = "local.test.Water";

/** Damage is remembered by image path, like the kernel's refusal. */
function verityWithDamage() {
  const damaged = new Set(), calls = [];
  return { damaged, calls, enable: (file) => fsverityDigestOfFile(file),
    async measure(file) { if (damaged.has(file)) throw Object.assign(new Error("damaged"), { code: "APP_DAMAGED" }); return fsverityDigestOfFile(file); },
    async commit(file) { await stat(file); calls.push(file); } };
}

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-damaged-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = async (version) => {
    const folder = path.join(root, `src-${version}`);
    await mkdir(folder);
    const manifest = { schemaVersion: 1, id: ID, kind: "web", name: "Water", permissions: [], url: "https://water.example.org/" };
    await writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
    await writeFile(path.join(folder, "page.txt"), `version ${version} `.repeat(20000));
    return (await buildPackage({ folder, out: path.join(root, "packages"), id: ID, kind: "web", name: "Water", version, manifest })).file;
  };
  return { root, home: path.join(root, "home"), build };
}

test("an install is committed once, in its final place and before state.json points at it", { skip }, async (t) => {
  const { home, build } = await setup(t);
  const verity = verityWithDamage(), state = path.join(home, "appmage", "apps", ID, "state.json");
  verity.commit = async (folder) => {
    verity.calls.push(folder);
    // A power cut kept state.json but not the folder's new name: the app was gone (found 2026-12-17).
    await stat(path.join(folder, "image.erofs"));
    await stat(path.join(folder, "app.json"));
    await assert.rejects(stat(state), { code: "ENOENT" });
  };
  await installPackageFile({ home, file: await build("1.0.0"), trust: "local", policy: { allowUnsigned: true }, verity });
  assert.deepEqual(verity.calls, [path.join(home, "appmage", "apps", ID, "versions", "1")]);
  await stat(state);
});

test("a commit that fails leaves nothing installed", { skip }, async (t) => {
  const { home, build } = await setup(t);
  const verity = { ...verityWithDamage(), commit: async () => { throw new Error("disk gone"); } };
  await assert.rejects(installPackageFile({ home, file: await build("1.0.0"), trust: "local", policy: { allowUnsigned: true }, verity }), /disk gone/u);
  await assert.rejects(stat(path.join(home, "appmage", "apps", ID, "versions", "1")), { code: "ENOENT" });
});

test("installing a damaged app again replaces it and keeps its data", { skip }, async (t) => {
  const { home, build } = await setup(t);
  const verity = verityWithDamage(), file = await build("1.0.0");
  await installPackageFile({ home, file, trust: "local", policy: { allowUnsigned: true }, verity });
  const data = path.join(appDataFolder(home, ID), "notes.txt");
  await writeFile(data, "mine");
  verity.damaged.add(path.join(home, "appmage", "apps", ID, "versions", "1", "image.erofs"));
  const again = await installPackageFile({ home, file, trust: "local", policy: { allowUnsigned: true }, verity });
  const state = JSON.parse(await readFile(path.join(home, "appmage", "apps", ID, "state.json"), "utf8"));
  assert.equal(state.current, 2);
  assert.equal(state.previous, null, "the damaged copy is not a version to go back to");
  assert.deepEqual(state.versions, [2]);
  await assert.rejects(stat(path.join(home, "appmage", "apps", ID, "versions", "1")), { code: "ENOENT" });
  assert.equal(await readFile(data, "utf8"), "mine");
  assert.equal(again.dataKept, true);
});

test("an update of an app whose image can't be read downloads everything", { skip }, async (t) => {
  const { root, home, build } = await setup(t);
  const verity = verityWithDamage(), repo = path.join(root, "repo");
  await installPackageFile({ home, file: await build("1.0.0"), trust: "local", policy: { allowUnsigned: true }, verity });
  await publishToRepo({ file: await build("1.1.0"), repo });
  const image = path.join(home, "appmage", "apps", ID, "versions", "1", "image.erofs");
  await rm(image);
  await mkdir(image); // exists, but reading it fails
  const result = await updateFromRepo({ home, id: ID, repo, trust: "local", policy: { allowUnsigned: true }, verity });
  assert.equal(result.updated, true);
  assert.equal(result.reusedBytes, 0);
});

test("the kernel helper commits a folder and reports an ordinary file without verity", async (t) => {
  const { root } = await setup(t);
  const file = path.join(root, "plain");
  await writeFile(file, "x".repeat(5000));
  await kernelVerity.commit(root);
  await assert.rejects(kernelVerity.commit(path.join(root, "missing")));
  await assert.rejects(kernelVerity.measure(file), { code: "VERITY_UNSUPPORTED" });
});

test("the notice is plain, translated, and sent once per app", async (t) => {
  const { home } = await setup(t);
  await mkdir(path.join(home, "appmage", "apps", ID), { recursive: true });
  await writeFile(path.join(home, "appmage", "apps", ID, "state.json"), JSON.stringify({ name: "Water" }));
  const sent = [];
  const appServer = { getService: async (name) => name === "OSNotificationService" ? { addNotification: async (n) => { sent.push(n); } } : { getSettings: async () => ({ language: "es" }) } };
  await notifyDamagedApp({ appServer, home, id: ID });
  assert.equal(sent[0].title, "Hay que volver a instalar Water");
  assert.equal(sent[0].id, damagedAppNotice({ id: ID }, (key) => key).id);
  assert.doesNotMatch(JSON.stringify(sent[0]), /verity|EMSGSIZE|damaged;/u);
});
