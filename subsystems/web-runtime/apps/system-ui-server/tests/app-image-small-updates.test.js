// A small app's image is cut at every 4 KiB EROFS block, so a one-line change fetches a
// few blocks instead of the whole image; an install made with content-defined chunks (every
// package before 2026-12-07) still updates and reuses its unchanged blocks.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPackage, CHUNKING, chunkIndex, findMkfs, MAGIC, readEnvelope, signBody } from "../src/server/creations/AppImage.js";
import { installPackageFile as realInstallPackageFile } from "../src/server/creations/AppPackages.js";
import { publishToRepo, updateFromRepo as realUpdateFromRepo } from "../src/server/creations/AppUpdates.js";
import { fsverityDigestOfFile } from "../src/server/creations/FsVerity.js";

const standInVerity = { enable: (file) => fsverityDigestOfFile(file), measure: (file) => fsverityDigestOfFile(file), commit: async () => {} };
const installPackageFile = (input) => realInstallPackageFile({ verity: standInVerity, ...input });
const updateFromRepo = (input) => realUpdateFromRepo({ verity: standInVerity, ...input });
const skip = (await findMkfs().then(() => true, () => false)) ? false : "mkfs.erofs (erofs-utils) is not installed";
const ID = "local.test.SmallWater";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicRaw: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), name: "Tester" };
}

// About the size of the Assistant-built Water Tracker: a manifest, a client component and a backend.
const lines = (n, word) => Array.from({ length: n }, (_, i) => `export const ${word}${i} = (value) => value * ${i} + ${(i * 7919) % 1000}; // ${word} line ${i}`).join("\n");
async function smallApp(folder, change = "") {
  await rm(folder, { recursive: true, force: true });
  await mkdir(path.join(folder, "src", "client"), { recursive: true });
  await mkdir(path.join(folder, "src", "server"), { recursive: true });
  const manifest = { schemaVersion: 1, id: ID, kind: "web", name: "Small Water", url: "https://water.example.org/", permissions: [] };
  await writeFile(path.join(folder, "app.json"), JSON.stringify(manifest));
  await writeFile(path.join(folder, "src", "client", "App.js"), `${lines(60, "client")}\n// ${change}\n`);
  await writeFile(path.join(folder, "src", "server", "main.js"), lines(60, "server"));
  return manifest;
}

async function pack(dir, name, signer, version, change) {
  const manifest = await smallApp(path.join(dir, "src"), change);
  return buildPackage({ folder: path.join(dir, "src"), out: path.join(dir, name), id: ID, kind: "web", name: "Small Water", version, manifest, signer });
}

test("a small image is cut at every block: a one-line change fetches a few blocks, not the image", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "small-update-"));
  try {
    const home = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    const signer = keyPair();
    const v1 = await pack(dir, "1", signer, "1.0.0", "first");
    const { envelope } = await readEnvelope(v1.file);
    assert.equal(envelope.body.chunking, CHUNKING.block);
    assert.ok(envelope.body.chunks.length >= 3, `${envelope.body.chunks.length} chunks for a ${envelope.body.image.size}-byte image`);
    await publishToRepo({ file: v1.file, repo });
    await installPackageFile({ home, file: v1.file, trust: "local" });
    const v2 = await pack(dir, "2", signer, "1.0.1", "second");
    await publishToRepo({ file: v2.file, repo });
    const update = await updateFromRepo({ home, id: ID, repo, trust: "local" });
    assert.equal(update.updated, true);
    assert.ok(update.reusedBytes > 0, "unchanged blocks are reused");
    assert.ok(update.fetchedBytes < update.fullSize, `fetched ${update.fetchedBytes} of ${update.fullSize}`);
    assert.equal(update.fetchedBytes + update.reusedBytes, update.fullSize);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** The same package as an older OS built it: content-defined chunks, no chunking field. */
async function asContentDefined(file, signer) {
  const { envelope, imageOffset } = await readEnvelope(file);
  const image = (await readFile(file)).subarray(imageOffset);
  const body = { ...envelope.body, chunks: chunkIndex(image, CHUNKING.cdc) };
  delete body.chunking;
  const head = Buffer.from(JSON.stringify({ body, signature: signBody(body, signer.privateKey) }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  const out = `${file}.cdc.appmage`;
  await writeFile(out, Buffer.concat([MAGIC, length, head, image]));
  return { file: out, chunks: body.chunks.length };
}

test("an install with content-defined chunks updates to a block-cut version and reuses its blocks", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "small-cross-"));
  try {
    const home = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    const signer = keyPair();
    const old = await asContentDefined((await pack(dir, "1", signer, "1.0.0", "first")).file, signer);
    assert.equal(old.chunks, 1, "an older OS put the whole small image in one chunk");
    await installPackageFile({ home, file: old.file, trust: "local" });
    const v2 = await pack(dir, "2", signer, "1.0.1", "second");
    await publishToRepo({ file: v2.file, repo });
    const update = await updateFromRepo({ home, id: ID, repo, trust: "local" });
    assert.equal(update.updated, true);
    assert.ok(update.reusedBytes > 0, `reused ${update.reusedBytes} of ${update.fullSize} from the content-defined install`);
    assert.ok(update.fetchedBytes < update.fullSize);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
