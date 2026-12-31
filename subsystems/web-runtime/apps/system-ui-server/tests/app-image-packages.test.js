// Signed .appmage packages (one read-only EROFS image per version), signature and
// key pinning, id squatting, side-load sources, diff updates, rollback and the kill switch.
import { installPackage } from "./helpers/folder-installed-app.js"; // as an earlier release left it
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPackage, chunkBoundaries, extractImage, findMkfs, readEnvelope, signRotation, verifyPackage } from "../src/server/creations/AppImage.js";
import {
  allowSource, disablePackage, enablePackage, installedAppRoot, installPackageFile as realInstallPackageFile, listPackages, registryEntries, rollbackPackage as realRollbackPackage, uninstallPackage,
} from "../src/server/creations/AppPackages.js";
import { publishToRepo, updateFromRepo as realUpdateFromRepo } from "../src/server/creations/AppUpdates.js";
import { fsverityDigest, fsverityDigestOfFile } from "../src/server/creations/FsVerity.js";
import { memoryItems, PublisherKeys } from "../src/server/creations/PublisherKeys.js";
import { unpackImage } from "../src/server/creations/CreationPackages.js";

// This host's file systems have no fs-verity (the dev VM's btrfs does: tests/root1/test_app_images.py
// and the live check use the kernel). The stand-in computes the same digest FsVerity.js signs.
const standInVerity = { enable: (file) => fsverityDigestOfFile(file), measure: (file) => fsverityDigestOfFile(file), commit: async () => {} };
const installPackageFile = (input) => realInstallPackageFile({ verity: standInVerity, ...input });
const rollbackPackage = input => realRollbackPackage({ verity: standInVerity, ...input });
const updateFromRepo = (input) => realUpdateFromRepo({ verity: standInVerity, ...input });

const hasErofs = await findMkfs().then(() => true, () => false);
const skip = hasErofs ? false : "mkfs.erofs (erofs-utils) is not installed";
const tmp = (name) => mkdtemp(path.join(os.tmpdir(), `appimage-${name}-`));
const ID = "local.test.Water";

function keyPair(name = "Tester") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicRaw: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), name };
}

const filler = (n, seed) => {
  let x = seed;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) { x = (x * 1103515245 + 12345) & 0x7fffffff; out[i] = 97 + (x % 26); }
  return out;
};

async function appFixture(folder, { version = 1, permissions = [], id = ID, kind = "web" } = {}) {
  await rm(folder, { recursive: true, force: true });
  await mkdir(path.join(folder, "lib"), { recursive: true });
  const manifest = { schemaVersion: 1, id, kind, name: "Water", permissions,
    ...(kind === "web" ? { url: "https://water.example.org/" } : {
      launch: { mode: "component", component: { module: "main.js", export: "Water" } }, backend: { mode: "none" }
    }) };
  await writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
  for (let i = 0; i < 30; i += 1) await writeFile(path.join(folder, "lib", `m${i}.js`), filler(16000 + i * 100, i + 1));
  await writeFile(path.join(folder, "main.js"), `// version ${version}\n${filler(24000, 77)}`);
  return manifest;
}

async function pack(folder, out, signer, { version = "1.0.0", rotation, ...opts } = {}) {
  const manifest = await appFixture(folder, { version: Number(version.split(".").at(-1)) + 1, ...opts });
  return buildPackage({ folder, out, id: manifest.id, kind: manifest.kind, name: "Water", version, manifest, signer, rotation });
}

const fakeMounts = () => {
  const calls = [];
  return { calls, async mount(p) { calls.push(["mount", p]); return { path: `/run/appmage/apps/1000/${p.id}@${p.slot}` }; },
    async unmount(p) { calls.push(["unmount", p]); return { ok: true }; } };
};

test("a package is reproducible: the same files give the same image and chunks", { skip }, async () => {
  const dir = await tmp("repro");
  const signer = keyPair();
  const a = await pack(path.join(dir, "src"), path.join(dir, "a"), signer);
  const b = await pack(path.join(dir, "src"), path.join(dir, "b"), signer);
  assert.equal(a.imageSha256, b.imageSha256);
  assert.deepEqual(await readFile(a.file), await readFile(b.file));
  const { envelope } = await readEnvelope(a.file);
  assert.equal(envelope.body.image.fs, "erofs");
  assert.equal(envelope.body.files.length, 32);
  assert.equal(envelope.body.chunks.reduce((sum, [, size]) => sum + size, 0), envelope.body.image.size);
});

test("content-defined chunking cuts at the same places after an insertion", () => {
  const data = filler(400000, 3);
  const shifted = Buffer.concat([Buffer.from("inserted bytes"), data]);
  const ends = (buffer, offset) => new Set(chunkBoundaries(buffer).map(([start, size]) => start + size - offset));
  const before = ends(data, 0);
  const after = ends(shifted, 14);
  const shared = [...before].filter((end) => after.has(end)).length;
  assert.ok(shared >= before.size - 2, `${shared} of ${before.size} cut points survive`);
});

test("signatures: a good package verifies; a changed image or header or a forged key is refused", { skip }, async () => {
  const dir = await tmp("sig");
  const built = await pack(path.join(dir, "src"), path.join(dir, "out"), keyPair());
  const ok = await verifyPackage(built.file);
  assert.equal(ok.signed, true);

  const bytes = await readFile(built.file);
  const flipped = Buffer.from(bytes);
  flipped[flipped.length - 100] ^= 1;
  await writeFile(path.join(dir, "image.appmage"), flipped);
  await assert.rejects(verifyPackage(path.join(dir, "image.appmage")), { code: "BAD_PACKAGE" });

  const { envelope, imageOffset } = await readEnvelope(built.file);
  const rewrite = async (name, env) => {
    const head = Buffer.from(JSON.stringify(env));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(head.length);
    await writeFile(path.join(dir, name), Buffer.concat([bytes.subarray(0, 8), len, head, bytes.subarray(imageOffset)]));
    return path.join(dir, name);
  };
  const renamed = { ...envelope, body: { ...envelope.body, manifest: { ...envelope.body.manifest, url: "https://evil.example.org/" } } };
  await assert.rejects(verifyPackage(await rewrite("header.appmage", renamed)), { code: "BAD_SIGNATURE" });
  const other = keyPair();
  const forged = { ...envelope, body: { ...envelope.body, publisher: { ...envelope.body.publisher, key: other.publicRaw } } };
  await assert.rejects(verifyPackage(await rewrite("forged.appmage", forged)), { code: "BAD_SIGNATURE" });
  const stripped = { ...envelope, signature: null };
  await assert.rejects(verifyPackage(await rewrite("stripped.appmage", stripped)), { code: "BAD_SIGNATURE" });
});

test("unsigned packages are refused unless the person chose them; signed side-loads need their source allowed", { skip }, async () => {
  const dir = await tmp("unsigned");
  const home = path.join(dir, "home");
  const unsigned = await pack(path.join(dir, "src"), path.join(dir, "u"), null);
  await assert.rejects(installPackageFile({ home, file: unsigned.file, trust: "side-loaded" }), { code: "UNSIGNED" });
  await assert.rejects(allowSource(home, { source: "unsigned" }), { code: "INVALID_COMMAND_INPUT" }, "no standing yes for unsigned packages");
  const installed = await installPackageFile({ home, file: unsigned.file, trust: "side-loaded", policy: { allowUnsigned: true } });
  assert.equal(installed.app.signed, false);

  const signer = keyPair("Example Labs");
  const signed = await pack(path.join(dir, "src2"), path.join(dir, "s"), signer, { id: "org.example.Water" });
  const refusal = await installPackageFile({ home, file: signed.file, trust: "side-loaded" }).catch((error) => error);
  assert.equal(refusal.code, "SOURCE_NOT_ALLOWED");
  assert.equal(refusal.source, `publisher:${signed.keyId}`);
  assert.equal(refusal.publisher.name, "Example Labs");
  await allowSource(home, { source: refusal.source, name: "Example Labs" });
  const ok = await installPackageFile({ home, file: signed.file, trust: "side-loaded" });
  assert.equal(ok.app.publisher, signed.keyId);
  assert.ok((await stat(path.join(home, "appmage", "apps", "org.example.Water", "versions", "1", "image.erofs"))).size > 0);
});

test("key pinning: an update signed by another key is refused; a rotation signed by the old key is accepted", { skip }, async () => {
  const dir = await tmp("pin");
  const home = path.join(dir, "home");
  const first = keyPair();
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), first);
  await installPackageFile({ home, file: v1.file, trust: "local" });
  const stranger = keyPair();
  const evil = await pack(path.join(dir, "src"), path.join(dir, "2"), stranger, { version: "1.0.1" });
  await assert.rejects(installPackageFile({ home, file: evil.file, trust: "local" }), { code: "KEY_CHANGED" });
  const unsigned = await pack(path.join(dir, "src"), path.join(dir, "3"), null, { version: "1.0.1" });
  await assert.rejects(installPackageFile({ home, file: unsigned.file, trust: "local", policy: { allowUnsigned: true } }), { code: "ID_TAKEN" });
  // A rotation the stranger signs itself is not a rotation.
  const selfSigned = await pack(path.join(dir, "src"), path.join(dir, "4"), stranger, { version: "1.0.1", rotation: { oldKey: first.publicRaw, signature: signRotation({ id: ID, newKey: stranger.publicRaw }, stranger.privateKey) } });
  await assert.rejects(installPackageFile({ home, file: selfSigned.file, trust: "local" }), { code: "KEY_CHANGED" });
  const rotated = await pack(path.join(dir, "src"), path.join(dir, "5"), stranger, { version: "1.0.1", rotation: { oldKey: first.publicRaw, signature: signRotation({ id: ID, newKey: stranger.publicRaw }, first.privateKey) } });
  const result = await installPackageFile({ home, file: rotated.file, trust: "local" });
  assert.equal(result.app.publisher, rotated.keyId);
  const state = JSON.parse(await readFile(path.join(home, "appmage", "apps", ID, "state.json"), "utf8"));
  assert.equal(state.publisher.rotatedFrom, v1.keyId);
  await rollbackPackage({ home, id: ID });
  assert.equal((await listPackages(home))[0].publisher, v1.keyId);
  await assert.rejects(installPackageFile({ home, file: v1.file, trust: "local" }), { code: "KEY_CHANGED" });
  await rollbackPackage({ home, id: ID });
  assert.equal((await listPackages(home))[0].publisher, rotated.keyId);
});

test("id squatting: OS app ids, registry system ids and an id installed from another source are refused", { skip }, async () => {
  const dir = await tmp("squat");
  const home = path.join(dir, "home");
  const signer = keyPair();
  const files = await pack(path.join(dir, "a"), path.join(dir, "o1"), signer, { id: "org.appmage.Files" }).catch((error) => error);
  assert.ok(files.file, "packaging itself is allowed; installing is not");
  await assert.rejects(installPackageFile({ home, file: files.file, trust: "local" }), { code: "SYSTEM_ID" });
  const shadow = await pack(path.join(dir, "b"), path.join(dir, "o2"), signer, { id: "com.vendor.Builtin" });
  await assert.rejects(installPackageFile({ home, file: shadow.file, trust: "local", policy: { isSystemId: (id) => id === "com.vendor.Builtin" } }), { code: "SYSTEM_ID" });
  // A local folder install of an id: a side-loaded package can't take it over.
  const folder = path.join(dir, "c");
  await appFixture(folder);
  await installPackage({ home, folder, trust: "local" });
  const squat = await pack(path.join(dir, "d"), path.join(dir, "o3"), signer);
  await allowSource(home, { source: `publisher:${squat.keyId}` });
  await assert.rejects(installPackageFile({ home, file: squat.file, trust: "side-loaded" }), { code: "ID_TAKEN" });
  // And a folder install can't replace a pinned, signed install.
  const home2 = path.join(dir, "home2");
  await installPackageFile({ home: home2, file: squat.file, trust: "local" });
  await assert.rejects(installPackage({ home: home2, folder, trust: "local" }), { code: "ID_TAKEN" });
});

test("diff update fetches only changed chunks; the switch is atomic and rollback keeps the previous image", { skip }, async () => {
  const dir = await tmp("diff");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const signer = keyPair();
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), signer, { version: "1.0.0" });
  await publishToRepo({ file: v1.file, repo });
  await installPackageFile({ home, file: v1.file, trust: "local" });
  const v2 = await pack(path.join(dir, "src"), path.join(dir, "2"), signer, { version: "1.0.1" });
  const published = await publishToRepo({ file: v2.file, repo: `file://${repo}` });
  assert.ok(published.newBytes < v2.imageSize / 4, `the repository stores ${published.newBytes} new bytes of ${v2.imageSize}`);
  const mounts = fakeMounts();
  const update = await updateFromRepo({ home, id: ID, repo, trust: "local", mounts });
  assert.equal(update.updated, true);
  assert.equal(update.to, "1.0.1");
  assert.equal(update.fullSize, v2.imageSize);
  assert.ok(update.fetchedBytes > 0 && update.fetchedBytes < update.fullSize / 4, `fetched ${update.fetchedBytes} of ${update.fullSize}`);
  assert.equal(update.fetchedBytes + update.reusedBytes, update.fullSize);
  const installedImage = await readFile(path.join(home, "appmage", "apps", ID, "versions", "2", "image.erofs"));
  const { imageOffset } = await readEnvelope(v2.file);
  assert.deepEqual(installedImage, (await readFile(v2.file)).subarray(imageOffset));
  assert.equal((await updateFromRepo({ home, id: ID, repo, trust: "local" })).updated, false);

  const rolled = await rollbackPackage({ home, id: ID });
  assert.equal(rolled.current, 1);
  assert.equal((await installedAppRoot({ home, id: ID, mounts })).root, `/run/appmage/apps/1000/${ID}@1`);
  assert.equal((await listPackages(home))[0].packageVersion, "1.0.0", "the list shows the version that is live after the rollback");
});

for (const kind of ["app", "web"]) {
  test(`signed ${kind} installations keep full and delta updates, rollback, grants and removal private`, { skip }, async t => {
    const { PermissionGate } = await import("../src/server/permissions/PermissionGate.js");
    const dir = await tmp("private-" + kind);
    t.after(() => rm(dir, { recursive: true, force: true }));
    const account = name => ({ home: path.join(dir, name), id: ID, trust: "store",
      gate: new PermissionGate({ file: path.join(dir, name + "-grants.json") }) });
    const a = account("a"), b = account("b");
    const repo = path.join(dir, "repo");
    const signer = keyPair();
    const build = version => pack(path.join(dir, "src"), path.join(dir, version), signer,
      { version, kind, permissions: ["camera"] });
    const first = await build("1.0.0");
    const second = await build("1.0.1");
    const root = user => path.join(user.home, "appmage", "apps", ID);
    const state = async user => JSON.parse(await readFile(path.join(root(user), "state.json"), "utf8"));
    async function check(user, version, expected) {
      const current = await state(user);
      assert.equal(current.packageVersion, version);
      assert.equal(current.imageSha256, expected.imageSha256);
      assert.equal((await listPackages(user.home))[0].packageVersion, version);
      const image = path.join(root(user), "versions", String(current.current), "image.erofs");
      assert.equal(await fsverityDigestOfFile(image), (await readEnvelope(expected.file)).envelope.body.image.verityDigest);
      return (await stat(image)).ino;
    }
    const [left, right] = await Promise.all([a, b].map(user => installPackageFile({ ...user, file: first.file })));
    await writeFile(path.join(right.dataFolder, "private"), "B");
    await a.gate.grant(ID, "camera");
    assert.notEqual(await check(a, "1.0.0", first), await check(b, "1.0.0", first));
    await installPackageFile({ ...a, file: second.file });
    await check(a, "1.0.1", second);
    await check(b, "1.0.0", first);
    await publishToRepo({ file: second.file, repo });
    const delta = await updateFromRepo({ ...b, repo, expectKey: (await state(b)).publisher.keyId });
    assert.ok(delta.reusedBytes > 0 && delta.fetchedBytes > 0);
    await check(b, "1.0.1", second);
    await rollbackPackage(a);
    await check(a, "1.0.0", first);
    assert.deepEqual(a.gate.grantedOf(ID), ["camera"]);
    assert.deepEqual(b.gate.grantedOf(ID), []);
    await uninstallPackage({ ...a, keepData: false });
    await assert.rejects(stat(left.dataFolder), { code: "ENOENT" });
    await check(b, "1.0.1", second);
    assert.equal(await readFile(path.join(right.dataFolder, "private"), "utf8"), "B");
    const before = await state(b);
    const previous = path.join(root(b), "versions", String(before.previous), "app.json");
    const original = await readFile(previous, "utf8");
    for (const change of [{ trust: "local" }, { permissions: ["location"] }]) {
      await writeFile(previous, JSON.stringify({ ...JSON.parse(original), ...change }));
      await assert.rejects(rollbackPackage(b), { code: "BROKEN" });
      assert.deepEqual(await state(b), before);
      assert.deepEqual(b.gate.grantedOf(ID), []);
    }
    await writeFile(previous, original);
    await assert.rejects(rollbackPackage({ ...b, verity: { measure: async () => "bad" } }), { code: "BROKEN" });
    assert.deepEqual(await state(b), before);
    await rollbackPackage(b);
    await check(b, "1.0.0", first);
  });
}

test("a damaged chunk in the repository installs nothing", { skip }, async () => {
  const dir = await tmp("badchunk");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const signer = keyPair();
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), signer, { version: "1.0.0" });
  await installPackageFile({ home, file: v1.file, trust: "local" });
  const v2 = await pack(path.join(dir, "src"), path.join(dir, "2"), signer, { version: "1.0.1" });
  await publishToRepo({ file: v2.file, repo });
  const { envelope } = await readEnvelope(v2.file);
  const have = new Set((await readEnvelope(v1.file)).envelope.body.chunks.map(([hash]) => hash));
  const [hash] = envelope.body.chunks.find(([h]) => !have.has(h));
  const handle = await open(path.join(repo, ID, "chunks", hash), "r+");
  await handle.write(Buffer.from("X"), 0, 1, 10);
  await handle.close();
  await assert.rejects(updateFromRepo({ home, id: ID, repo, trust: "local" }), { code: "BAD_PACKAGE" });
  const state = JSON.parse(await readFile(path.join(home, "appmage", "apps", ID, "state.json"), "utf8"));
  assert.equal(state.current, 1);
  assert.deepEqual(state.versions, [1]);
});

test("an update that adds permissions asks first", { skip }, async () => {
  const dir = await tmp("perm");
  const home = path.join(dir, "home");
  const signer = keyPair();
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), signer);
  await installPackageFile({ home, file: v1.file, trust: "local" });
  const v2 = await pack(path.join(dir, "src"), path.join(dir, "2"), signer, { version: "1.0.1", permissions: ["notifications"] });
  const refused = await installPackageFile({ home, file: v2.file, trust: "local" }).catch((error) => error);
  assert.equal(refused.code, "PERMISSIONS_ADDED");
  assert.deepEqual(refused.added, ["notifications"]);
  assert.equal((await installPackageFile({ home, file: v2.file, trust: "local", policy: { acceptPermissions: ["notifications"] } })).app.packageVersion, "1.0.1");
});

test("kill switch: a disabled or known-bad app won't start, is unmounted, keeps its data", { skip }, async () => {
  const dir = await tmp("kill");
  const home = path.join(dir, "home");
  const signer = keyPair();
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), signer);
  await installPackageFile({ home, file: v1.file, trust: "local" });
  await writeFile(path.join(home, "appmage", "app-data", ID, "log.json"), "[1,2,3]");
  const mounts = fakeMounts();
  assert.equal((await installedAppRoot({ home, id: ID, mounts })).image, true);
  const off = await disablePackage({ home, id: ID, reason: "Testing", mounts });
  assert.equal(off.dataKept, true);
  assert.deepEqual(mounts.calls.at(-1), ["unmount", { id: ID, slot: 1 }]);
  await assert.rejects(installedAppRoot({ home, id: ID, mounts }), { code: "APP_DISABLED" });
  assert.equal((await registryEntries(home)).length, 0);
  await enablePackage({ home, id: ID });
  let killed = null;
  await assert.rejects(installedAppRoot({ home, id: ID, mounts, knownBad: [{ imageSha256: v1.imageSha256, reason: "Steals data" }], onKilled: (r) => { killed = r; } }), { code: "APP_DISABLED" });
  assert.equal(killed.disabled.by, "known-bad");
  assert.equal(await readFile(path.join(home, "appmage", "app-data", ID, "log.json"), "utf8"), "[1,2,3]");
  await assert.rejects(installPackageFile({ home: path.join(dir, "h2"), file: v1.file, trust: "local", policy: { knownBad: [{ keyId: v1.keyId }] } }), { code: "KNOWN_BAD" });
  await uninstallPackage({ home, id: ID, keepData: true, mounts });
  assert.deepEqual(mounts.calls.at(-1), ["unmount", { id: ID, slot: 1 }]);
});

test("the publisher key is made once and reused; each store account gets its own", async () => {
  const items = memoryItems();
  const keys = new PublisherKeys({ items, name: "me" });
  const first = await keys.signer();
  const second = await keys.signer();
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.keyId, second.keyId);
  assert.match(items.items[0].secret, /BEGIN PRIVATE KEY/u);
  // Per store account: none until made, then that one, and the computer's default stays the first key.
  const asha = { portal: "https://portal.test/", publisherId: "pub-1", displayName: "Asha" };
  assert.equal(await keys.signerFor(asha), null);
  const made = await keys.createFor(asha);
  assert.equal((await keys.signerFor({ ...asha, portal: "https://portal.test" })).keyId, made.keyId, "the portal address is compared without a trailing slash");
  assert.equal(await keys.signerFor({ ...asha, publisherId: "pub-2" }), null);
  assert.equal(await keys.signerFor({ ...asha, portal: "https://other.test" }), null, "the same publisher id on another portal is another account");
  assert.equal((await keys.signer()).keyId, first.keyId);
  await keys.update(made.keyId, { status: "revoked" });
  assert.equal(await keys.signerFor(asha), null, "a revoked key never signs for its account again");
  assert.equal((await keys.list()).length, 2);
  assert.equal(JSON.stringify(await keys.list()).includes("PRIVATE"), false);
});

test("a widget package unpacks without mounting and every file matches its signed hash", { skip }, async () => {
  const dir = await tmp("widget");
  const folder = path.join(dir, "w");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "extension.json"), JSON.stringify({ id: "water-glass", name: "Water", kind: "widget", entry: "index.html" }));
  await writeFile(path.join(folder, "index.html"), "<div>water</div>");
  const built = await buildPackage({ folder, out: path.join(dir, "o"), id: "water-glass", kind: "widget", name: "Water", version: "1.0.0", manifest: { kind: "widget", id: "water-glass" }, signer: keyPair() });
  const verified = await verifyPackage(built.file);
  const [entry, ...rest] = verified.body.files;
  for (const files of [[entry, entry, ...rest], [[entry[0], entry[1], entry[2] + 1], ...rest]]) {
    const altered = { ...verified, body: { ...verified.body, files } };
    await assert.rejects(unpackImage({ file: built.file, verified: altered, into: path.join(dir, "x-" + files.length) }), { code: "BAD_PACKAGE" });
  }
  await unpackImage({ file: built.file, verified, into: path.join(dir, "x") });
  assert.equal(await readFile(path.join(dir, "x", "index.html"), "utf8"), "<div>water</div>");
});

test("the permission gate follows install, update, rollback and uninstall", { skip }, async () => {
  const { PermissionGate } = await import("../src/server/permissions/PermissionGate.js");
  const dir = await tmp("gate");
  const home = path.join(dir, "home");
  const gate = new PermissionGate({ file: path.join(dir, "grants.json") });
  const signer = keyPair();
  const state = async () => Object.fromEntries((await gate.list())[0].permissions.map((p) => [p.key, p.granted]));
  const v1 = await pack(path.join(dir, "src"), path.join(dir, "1"), signer, { permissions: ["notifications", "camera"] });
  const first = await installPackageFile({ home, file: v1.file, trust: "local", gate });
  assert.deepEqual(first.permissions.granted, ["notifications"], "low risk at install; the camera is asked at first use");
  assert.deepEqual(await state(), { notifications: true, camera: false });
  await gate.grant(ID, "camera");
  const v2 = await pack(path.join(dir, "src"), path.join(dir, "2"), signer, { version: "1.0.1", permissions: ["notifications", "camera", "location", "media.read"] });
  const updated = await installPackageFile({ home, file: v2.file, trust: "local", gate, policy: { acceptPermissions: ["location", "media.read"] } });
  assert.deepEqual(updated.permissions.added.sort(), ["location", "media.read"]);
  assert.deepEqual(await state(), { notifications: true, camera: true, location: false, "media.read": false }, "the person's camera grant is kept; the added ones ask");
  await rollbackPackage({ home, id: ID, gate });
  assert.deepEqual(await state(), { notifications: true, camera: true }, "back to what the live version declares");
  await uninstallPackage({ home, id: ID, keepData: false, gate });
  assert.deepEqual(await gate.list(), []);
  // A folder install registers too.
  const folder = path.join(dir, "f");
  await appFixture(folder, { id: "local.test.Folder", permissions: ["notifications"] });
  await installPackage({ home, folder, trust: "local", gate });
  assert.deepEqual(gate.grantedOf("local.test.Folder"), ["notifications"]);
});

test("an app from an earlier release whose manifest has a permission of that time can be rolled back to", { skip }, async () => {
  const { PermissionGate } = await import("../src/server/permissions/PermissionGate.js");
  const dir = await tmp("earlier");
  const home = path.join(dir, "home");
  const gate = new PermissionGate({ file: path.join(dir, "grants.json") });
  const signer = keyPair();
  const allowed = await pack(path.join(dir, "src"), path.join(dir, "1"), signer, { permissions: ["notifications"] });
  await installPackageFile({ home, file: allowed.file, trust: "local", gate });
  // What release 0.3.0 left on the disk for the same app with a plain "network" permission.
  const earlier = await pack(path.join(dir, "src"), path.join(dir, "0"), signer, { permissions: ["notifications", "network"] });
  await assert.rejects(installPackageFile({ home: path.join(dir, "new"), file: earlier.file, trust: "local" }), /network/u, "a new install must name its sites");
  const root = path.join(home, "appmage", "apps", ID);
  const slot = path.join(root, "versions", "1");
  const verified = await verifyPackage(earlier.file);
  await rm(path.join(slot, "image.erofs"), { force: true });
  await extractImage(earlier.file, verified.imageOffset, path.join(slot, "image.erofs"), verified.body.image.sha256);
  const edit = async (file, fn) => writeFile(file, JSON.stringify(fn(JSON.parse(await readFile(file, "utf8")))));
  await edit(path.join(slot, "package.json"), (record) => ({ ...record, body: verified.body, signature: verified.signature }));
  await edit(path.join(slot, "app.json"), (manifest) => ({ ...manifest, permissions: ["notifications", "network"] }));
  await edit(path.join(root, "state.json"), (state) => ({ ...state, imageSha256: verified.body.image.sha256 }));

  const update = await pack(path.join(dir, "src"), path.join(dir, "2"), signer, { version: "1.0.1", permissions: ["notifications", "network:api.example.org"] });
  await installPackageFile({ home, file: update.file, trust: "local", gate, policy: { acceptPermissions: ["network:api.example.org"] } });
  const back = await rollbackPackage({ home, id: ID, gate });
  assert.equal(back.current, 1);
  assert.deepEqual((await gate.list())[0].permissions.map((p) => p.key), ["notifications"], "it runs without the permission that names no site");
});

test("fs-verity digests equal the kernel's measure (sha256, 4 KiB blocks, no salt)", () => {
  // Measured with FS_IOC_MEASURE_VERITY on the dev VM (btrfs) for bytes (i * 7 + 3) % 251.
  const kernel = {
    0: "3d248ca542a24fc62d1c43b916eae5016878e2533c88238480b26128a1f1af95",
    1: "83334d2a5a79c35ecec7b206551570ffb7c723db2fb0ea790e9f63bfb4992858",
    4096: "1c628b821895d32da6e3899489770f6608770849d3e6d90ebd9869e5d65e2546",
    4097: "1881b167d9647d6bef2fef2ff235b6d81cbc5b2202fea369a2f4f4a957263fc2",
    131072: "97ce8bc8d9b2fffec8f8867cb4d2c0cf11708c183c65fa7ee5d06196962a6005",
    135169: "7110c33e9a7973d3a8b03d70fc11643226939d13b27d1d6709eee2fbf83060e8",
    1060921: "e5f23a1f29bc995ef59c0efa9dd284d4ef562a1de302a8c0aacdde7d0b317745",
  };
  for (const [size, digest] of Object.entries(kernel)) {
    const data = Buffer.alloc(Number(size));
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 7 + 3) % 251;
    assert.equal(fsverityDigest(data), digest, `${size} bytes`);
  }
});

test("the signed body carries the image's fs-verity digest; install refuses a file whose verity differs", { skip }, async () => {
  const dir = await tmp("verity");
  const built = await pack(path.join(dir, "src"), path.join(dir, "out"), keyPair());
  const { body, imageOffset } = await verifyPackage(built.file);
  assert.equal(body.image.verityDigest, fsverityDigest((await readFile(built.file)).subarray(imageOffset)));
  const lying = { enable: async () => "00".repeat(32) };
  await assert.rejects(realInstallPackageFile({ home: path.join(dir, "home"), file: built.file, trust: "local", verity: lying }), { code: "BAD_PACKAGE" });
  const unsupported = { enable: async () => { throw Object.assign(new Error("no verity"), { code: "VERITY_UNSUPPORTED" }); } };
  await assert.rejects(realInstallPackageFile({ home: path.join(dir, "home"), file: built.file, trust: "local", verity: unsupported }), { code: "VERITY_UNSUPPORTED" });
  assert.deepEqual(await listPackages(path.join(dir, "home")), [], "nothing half-installed");
  const mounts = fakeMounts();
  await installPackageFile({ home: path.join(dir, "home"), file: built.file, trust: "local" });
  await installedAppRoot({ home: path.join(dir, "home"), id: ID, mounts });
  assert.deepEqual(mounts.calls[0], ["mount", { id: ID, slot: 1, verityDigest: body.image.verityDigest }]);
});

test("a missing installed image never exposes the private metadata directory as the app", { skip }, async t => {
  const home = await tmp("missing-image");
  t.after(() => rm(home, { recursive: true, force: true }));
  const built = await pack(path.join(home, "src"), path.join(home, "out"), keyPair());
  await installPackageFile({ home, file: built.file, trust: "store" });
  const slot = path.join(home, "appmage", "apps", ID, "versions", "1");
  await rm(path.join(slot, "image.erofs"));
  const mounts = fakeMounts();
  await assert.rejects(installedAppRoot({ home, id: ID, mounts }), { code: "BROKEN" });
  await rm(path.join(slot, "package.json"));
  await assert.rejects(installedAppRoot({ home, id: ID, mounts }), { code: "BROKEN" });
  assert.equal(mounts.calls.length, 0);
});

test("concurrent opens share one mount and never reuse a slot for another digest", async () => {
  const { AppImageMounts } = await import("../src/server/creations/AppImageMounts.js");
  const client = fakeMounts();
  const mounts = new AppImageMounts({}, { client });
  Object.defineProperty(mounts, "log", { value: { info() {}, warn() {} } });
  const request = { id: ID, slot: 1, verityDigest: "ab".repeat(32) };
  const other = { ...request, verityDigest: "cd".repeat(32) };
  const first = mounts.mount(request);
  const second = mounts.mount(request);
  await assert.rejects(mounts.mount(other), { code: "DIGEST_MISMATCH" });
  assert.deepEqual(await first, await second);
  await assert.rejects(mounts.mount(other), { code: "DIGEST_MISMATCH" });
  assert.equal(client.calls.length, 1);
  mounts.release(request);
  assert.equal(mounts.mounted.get(ID + "@1").users, 1);
  await mounts.unmount(request);
  await mounts.mount(other);
  await mounts.unmount(other);
});

test("device launches use a signed private generation and require an authorized mount", { skip }, async t => {
  const home = await tmp("device-launch");
  t.after(() => rm(home, { recursive: true, force: true }));
  const built = await pack(path.join(home, "src"), path.join(home, "out"), keyPair());
  await installPackageFile({ home, file: built.file, trust: "store" });
  const slot = path.join(home, "appmage", "apps", ID, "versions", "1");
  const record = path.join(slot, "package.json");
  const envelope = JSON.parse(await readFile(record, "utf8"));
  await rm(path.join(slot, "image.erofs"));
  envelope.storage = "device";
  await writeFile(record, JSON.stringify(envelope));
  const mounts = fakeMounts();
  const launch = () => installedAppRoot({ home, id: ID, mounts });
  assert.equal((await launch()).root, "/run/appmage/apps/1000/" + ID + "@1");
  assert.deepEqual(mounts.calls, [["mount", { id: ID, slot: 1, verityDigest: envelope.body.image.verityDigest }]]);
  mounts.mount = async () => { throw Object.assign(new Error("Approval withdrawn"), { code: "NOT_FOUND" }); };
  await assert.rejects(launch(), { code: "NOT_FOUND" });
  envelope.body.image.verityDigest = "00".repeat(32);
  await writeFile(record, JSON.stringify(envelope));
  await assert.rejects(launch(), { code: "BROKEN" });
});

test("allowing a source does not hide the installed apps", async () => {
  const dir = await tmp("sources");
  const home = path.join(dir, "home");
  await appFixture(path.join(dir, "src"));
  await installPackage({ home, folder: path.join(dir, "src"), trust: "side-loaded" });
  await allowSource(home, { source: "publisher:0123456789abcdef0123456789abcdef", name: "Example" });
  assert.deepEqual((await listPackages(home)).map((app) => app.id), [ID]);
  assert.deepEqual((await registryEntries(home)).map((app) => app.id), [ID]);
});

/** CreationPackages over a throwaway home, as CreationService has it. */
async function packagesFor(root) {
  const { CreationPackages } = await import("../src/server/creations/CreationPackages.js");
  const home = path.join(root, "person");
  await mkdir(home, { recursive: true });
  const states = new Map();
  const service = { appServer: { getService: async () => null }, home: () => home, dataHome: () => path.join(home, "data"), verity: standInVerity, mounts: fakeMounts(),
    gate: { install: async () => ({}), update: async () => ({}) }, contentInstalled: async (kind, id) => states.has(`${kind}:${id}`),
    readState: async (kind, id) => states.get(`${kind}:${id}`) || null, writeState: async (kind, id, state) => { states.set(`${kind}:${id}`, state); },
    stateDir: () => path.join(home, "state"), install: async () => ({ verified: true }) };
  return { packages: new CreationPackages(service), home };
}

test("every way to install refuses the same packages", { skip }, async () => {
  const dir = await tmp("policy-table");
  const signer = keyPair("Example Labs");
  const { packages, home } = await packagesFor(dir);
  const widget = async (version, key, extra = {}) => {
    const folder = path.join(dir, `w-${version}`);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "index.html"), `<div>${version}</div>`);
    return (await buildPackage({ folder, out: path.join(home, "w"), id: "water-glass", kind: "widget", name: "Water", version, manifest: { kind: "widget", id: "water-glass" }, signer: key, ...extra })).file;
  };
  const app = async (version, key, extra = {}) => (await pack(path.join(dir, `a-${version}`), path.join(home, "a"), key, { version, ...extra })).file;
  const repo = path.join(home, "repo");
  const ways = {
    "an app file": { make: app, install: (file) => packages.install({ file }) },
    "a widget file": { make: widget, install: (file) => packages.install({ file }) },
    "an update from a repository": { make: async (...input) => { const file = await app(...input); await publishToRepo({ file, repo }); return file; },
      install: async (file) => packages.update({ appId: ID, repo, version: (await verifyPackage(file)).body.version }) },
  };
  await allowSource(packages.dataHome(), { source: `publisher:${(await verifyPackage(await app("1.0.0", signer))).body.publisher.keyId}` });
  for (const [name, way] of Object.entries(ways)) {
    if (!name.includes("update")) await way.install(await way.make("1.2.0", signer));
    const refused = async (what, file, code) => { const answer = await way.install(file).catch((error) => error); assert.equal(answer.code, code, `${name}: ${what}: ${answer.message || JSON.stringify(answer)}`); };
    await refused("older than what is installed", await way.make("1.1.0", signer), "OLDER_VERSION");
    await refused("unsigned", await way.make("1.3.0", null), "UNSIGNED");
    await refused("another publisher", await way.make("1.4.0", keyPair("Other")), "KEY_CHANGED");
    const bad = await way.make("1.5.0", signer);
    await writeFile(path.join(packages.dataHome(), "appmage/apps/known-bad.json"), JSON.stringify([{ imageSha256: (await verifyPackage(bad)).body.image.sha256 }]));
    await refused("on the known-bad list", bad, "KNOWN_BAD");
    await writeFile(path.join(packages.dataHome(), "appmage/apps/known-bad.json"), "[]");
    if (!name.includes("widget")) await refused("more permissions", await way.make("1.6.0", signer, { permissions: ["camera"] }), "PERMISSIONS_ADDED");
  }
});

test("an unsigned app folder installs only as the person's own choice, through the same policy as a file", { skip }, async () => {
  const dir = await tmp("unsigned-folder");
  const { packages, home } = await packagesFor(dir);
  const folder = path.join(home, "Projects", "water");
  await appFixture(folder);
  await assert.rejects(packages.install({ file: folder }), "a folder is no package file");
  const done = await packages.installUnsigned({ path: "~/Projects/water" });
  assert.deepEqual([done.app.trust, done.app.signed], ["side-loaded", false]);
  await appFixture(folder, { permissions: ["camera"] });
  await assert.rejects(packages.installUnsigned({ path: folder }), { code: "PERMISSIONS_ADDED" });
  await assert.rejects(packages.installUnsigned({ path: "/etc" }), { code: "OUTSIDE_HOME" });
  await writeFile(path.join(packages.dataHome(), "appmage/apps/known-bad.json"), JSON.stringify([{ id: ID }]));
  await assert.rejects(packages.installUnsigned({ path: folder }), { code: "KNOWN_BAD" });
});

test("only the installer calls the functions that put a package in place", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = path.resolve(import.meta.dirname, "../../../../..");
  const files = execFileSync("git", ["grep", "-lE", "\\b(installPackageFile|installVerified|unpackImage|extractImage)\\b", "--", "subsystems/web-runtime/apps/*/src/*.js"], { cwd: root, encoding: "utf8" }).trim().split("\n").map((file) => path.basename(file)).sort();
  assert.deepEqual(files, ["AppImage.js", "AppPackages.js", "AppStoreService.js", "AppUpdates.js", "CreationPackages.js"], "a new way to install goes through these, so installPolicy sees it");
  const source = await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/creations/AppPackages.js"), "utf8");
  assert.match(source.split("async function installVerified(")[1].slice(0, 700), /await installPolicy\(/u);
  const packages = await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/creations/CreationPackages.js"), "utf8");
  assert.ok(packages.indexOf("await desktopContentPolicy(") < packages.indexOf("await unpackImage({"), "before anything is unpacked");
});

test("a package that unpacks to more than its limit is refused before unpacking", async () => {
  const { listedFiles } = await import("../src/server/creations/CreationPackages.js");
  assert.equal(listedFiles({ files: [["a", "h", 5], ["b", "h", 5]] }, 10).size, 2);
  assert.throws(() => listedFiles({ files: [["a", "h", 5], ["b", "h", 6]] }, 10), { code: "PACKAGE_TOO_LARGE" });
  for (const files of [[], null, [["a", "h", -1]], [["a", "h", "5"]], [["a", "h", 1], ["a", "h", 1]]]) assert.throws(() => listedFiles({ files }), { code: "BAD_PACKAGE" });
});

test("package versions compare by number, with a test version before its release", async () => {
  const { compareVersions } = await import("../src/server/creations/PackageVersions.js");
  const order = ["0.9", "1.0.0-alpha", "1.0.0-beta.2", "1.0.0-beta.10", "1.0.0", "1.0.0-1", "1.0.1", "1.2", "1.10.0"];
  for (let i = 1; i < order.length; i += 1) assert.equal(compareVersions(order[i - 1], order[i]), -1, `${order[i - 1]} < ${order[i]}`);
  assert.equal(compareVersions("1.0", "1.0.0+build.7"), 0);
});
