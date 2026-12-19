// Chunked diff updates. A repository holds, per package id,
//   <repo>/<id>/index.json          { id, latest, versions: [ "1.0.0", ... ] }
//   <repo>/<id>/<version>.json      the signed envelope (body + signature) of that version
//   <repo>/<id>/chunks/<sha256>     each chunk of each version's image, once
// An update reads the new envelope (small), checks it like any package, reuses every chunk the
// installed image already has, fetches only the rest, rebuilds the image, checks its hash and
// installs it through the normal path (AppPackages.installPackageFile): atomic, the previous
// version kept for rollback. A repository is a local folder or file:// address, or a reader over
// the same layout elsewhere: the store's repository over https (StoreService).
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAGIC, MAX_IMAGE, SMALL_IMAGE, verifyPackage, chunkBoundariesFor, chunkingOf, readEnvelope, verifyBody } from "./AppImage.js";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { APP_ID_PATTERN, installedUpdateSource, installedPackageBody, installPackageFile } from "./AppPackages.js";

const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
const HEX = /^[0-9a-f]{64}$/u;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/u;

/** "1.10.0" > "1.9.2": numeric parts compared as numbers. */
export function compareVersions(a, b) {
  const pa = String(a).split(/[.+-]/u);
  const pb = String(b).split(/[.+-]/u);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? "0";
    const y = pb[i] ?? "0";
    const nx = Number(x);
    const ny = Number(y);
    const diff = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x < y ? -1 : x > y ? 1 : 0;
    if (diff) return Math.sign(diff);
  }
  return 0;
}

/** A repository location: a folder or a file:// URL (https comes with the store). */
export function repoPath(repo) {
  const value = String(repo || "").trim();
  if (value.startsWith("file://")) return fileURLToPath(value);
  if (path.isAbsolute(value)) return value;
  throw problem("INVALID_COMMAND_INPUT", "repo: an absolute folder or a file:// address.");
}

/**
 * How an update reads a repository: { json(relPath) -> object|null, chunk(id, hash) -> Buffer|null }.
 * localRepo() reads a folder; the store hands in its own over https.
 */
export function localRepo(repo) {
  const root = repoPath(repo);
  return {
    root,
    async json(rel) { return JSON.parse(await readFile(path.join(root, rel), "utf8").catch(() => "null")); },
    async chunk(id, hash) { return readFile(path.join(root, id, "chunks", hash)).catch(() => null); },
  };
}

/**
 * The installed image's chunks for an update cut another way (a block-cut update over a
 * content-defined install, or the reverse): the image is cut the way the update is, so every
 * unchanged block is still reused. Only for images small enough to read at once; larger ones
 * fall back to fetching what the installed index can't supply.
 */
async function* recutImageChunks({ file, stream, body }, chunking, wanted) {
  const info = stream ? body.image : await stat(file).catch(() => null);
  if (!info || info.size > SMALL_IMAGE * 4) return;
  const bytes = stream ? Buffer.alloc(info.size) : await readFile(file);
  if (stream) {
    let offset = 0;
    for await (const block of stream) offset += block.copy(bytes, offset);
    if (offset !== info.size) throw problem("BROKEN", "Incomplete installed image.");
  }
  for (const [offset, size] of chunkBoundariesFor(bytes, chunking)) {
    const buffer = bytes.subarray(offset, offset + size);
    const hash = createHash("sha256").update(buffer).digest("hex");
    if (wanted.has(hash)) yield [hash, buffer];
  }
}

// Agent socket boundaries are independent of signed chunk boundaries.
// Emit each verified chunk before assembling another.
async function* streamedChunks(stream, chunks, wanted) {
  let index = 0;
  let used = 0;
  let buffer;
  for await (const block of stream) {
    let start = 0;
    while (start < block.length) {
      const [hash, size] = chunks[index] || [];
      if (!Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024) throw problem("BROKEN", "Invalid installed chunk index.");
      if (!used && wanted.has(hash)) buffer = Buffer.alloc(size);
      const count = Math.min(size - used, block.length - start);
      buffer?.set(block.subarray(start, start + count), used);
      start += count;
      used += count;
      if (used === size) {
        if (buffer && createHash("sha256").update(buffer).digest("hex") === hash) yield [hash, buffer];
        buffer = null;
        used = 0;
        index++;
      }
    }
  }
  if (used || index !== chunks.length) throw problem("BROKEN", "Incomplete installed chunk index.");
}

/** What can still be read of the installed image; the rest is downloaded. */
async function* readable(chunks) {
  try {
    yield* chunks;
  } catch (error) {
    Logger.getLogger("os-core", "AppUpdates").warn("Installed image not readable; downloading the rest", { code: error.code });
  }
}

async function writeAt(file, buffer, position) {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesWritten) throw problem("BROKEN", "Incomplete package write.");
    offset += bytesWritten;
  }
}

/** Add one package file to a repository (its envelope, its new chunks, the index). */
export async function publishToRepo({ file, repo }) {
  const root = repoPath(repo);
  const { envelope, imageOffset } = await readEnvelope(file);
  const { body } = envelope;
  if (!APP_ID_PATTERN.test(body.id) && !/^[a-z0-9][a-z0-9-]{1,119}$/u.test(body.id)) throw problem("INVALID_PACKAGE", "The package id is not valid.");
  if (!VERSION.test(body.version)) throw problem("INVALID_PACKAGE", "The package version is not valid.");
  const dir = path.join(root, body.id);
  await mkdir(path.join(dir, "chunks"), { recursive: true });
  const wanted = new Set(body.chunks.map(([hash]) => hash));
  const chunks = streamedChunks(createReadStream(file, { start: imageOffset }), body.chunks, wanted);
  let added = 0;
  let addedBytes = 0;
  for await (const [hash, buffer] of chunks) {
    wanted.delete(hash);
    const target = path.join(dir, "chunks", hash);
    if (await stat(target).catch(() => null)) continue;
    await writeFile(`${target}.tmp`, buffer);
    await rename(`${target}.tmp`, target);
    added += 1;
    addedBytes += buffer.length;
  }
  if (wanted.size) throw problem("BAD_PACKAGE", "The package does not match its chunk index.");
  await writeFile(path.join(dir, `${body.version}.json`), JSON.stringify(envelope));
  const index = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8").catch(() => "null")) || { id: body.id, versions: [] };
  if (!index.versions.includes(body.version)) index.versions.push(body.version);
  index.versions.sort(compareVersions);
  index.latest = index.versions.at(-1);
  await writeFile(path.join(dir, "index.json.tmp"), JSON.stringify(index, null, 2));
  await rename(path.join(dir, "index.json.tmp"), path.join(dir, "index.json"));
  return { id: body.id, version: body.version, repo: root, chunks: body.chunks.length, newChunks: added, newBytes: addedBytes };
}

/** What a repository offers for an installed id, without fetching anything else. */
export async function checkForUpdate({ home, id, repo, reader = localRepo(repo) }) {
  const index = await reader.json(`${id}/index.json`);
  if (!index?.latest) throw problem("NOT_FOUND", `The repository has no "${id}". Package the new version into it first (CreationRpc.package with this repo), then update from it.`);
  const installed = await installedPackageBody(home, id);
  return { id, installed: installed?.version || null, latest: index.latest, update: !installed || compareVersions(index.latest, installed.version) > 0 };
}

/**
 * Update an installed app from a repository with only the chunks it lacks.
 * Returns the bytes fetched against the full image size. Nothing changes unless the rebuilt
 * image matches the signed hash; the switch is the normal atomic install.
 */
export async function updateFromRepo({ home, id, repo, reader = localRepo(repo), version, trust, policy = {}, mounts = null, gate = null, verity, expectKey = null, storeEntry = null, report }) {
  const offer = await checkForUpdate({ home, id, reader });
  const target = version || offer.latest;
  if (!VERSION.test(target)) throw problem("INVALID_COMMAND_INPUT", "version: as listed by the repository.");
  if (!version && !offer.update) return { id, updated: false, installed: offer.installed, latest: offer.latest };
  const envelope = await reader.json(`${id}/${target}.json`);
  if (!envelope?.body) throw problem("NOT_FOUND", `The repository has no ${id} ${target}.`);
  const { body, signature } = envelope;
  if (body.id !== id || body.version !== target) throw problem("BAD_PACKAGE", "The repository entry is for another app or version.");
  if (storeEntry && (!signature || !expectKey || storeEntry.id !== id || storeEntry.kind !== body.kind ||
      storeEntry.latest.version !== target || storeEntry.appKey.key !== body.publisher?.key ||
      storeEntry.latest.imageSha256 !== body.image?.sha256 || storeEntry.latest.verityDigest !== body.image?.verityDigest)) {
    throw problem("BAD_PACKAGE", "The update does not match the public Store listing.");
  }
  if (signature !== null && !verifyBody(body, signature)) throw problem("BAD_SIGNATURE", "The update's signature does not match; nothing was fetched.");
  // A store source is pinned to the store key it lists: anything else stops before fetching.
  if (expectKey && body.publisher?.keyId !== expectKey) throw problem("KEY_CHANGED", "The update is not signed with the store key this app was installed with; nothing was fetched.");
  if (!Array.isArray(body.chunks) || !Number.isSafeInteger(body.image?.size) || body.image.size < 2048 || body.image.size > MAX_IMAGE) {
    throw problem("BAD_PACKAGE", "The update's chunk index is damaged.");
  }
  // Index positions, not contents. Write a verified chunk directly into every
  // destination in the temporary package, even when the new order differs.
  const missing = new Map();
  let position = 0;
  for (const entry of body.chunks) {
    const [hash, size] = Array.isArray(entry) ? entry : [];
    const item = missing.get(hash);
    if (!HEX.test(hash) || !Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024 || (item && item.size !== size)) {
      throw problem("BAD_PACKAGE", "The update's chunk index is damaged.");
    }
    if (item) item.offsets.push(position);
    else missing.set(hash, { size, offsets: [position] });
    position += size;
  }
  if (position !== body.image.size) throw problem("BAD_PACKAGE", "The update's chunk index does not cover its image.");

  // The installed copy only saves download. If it is damaged, everything is fetched instead, which
  // is how an update repairs the app; every chunk is checked against its signed hash either way.
  const source = await installedUpdateSource(home, id, mounts).catch(async (error) => {
    const body = await installedPackageBody(home, id);
    if (!body || error.code === "BROKEN") throw error;
    return { body };
  });
  const { body: installedBody, file, stream } = source;
  const local = !file && !stream ? []
    : chunkingOf(installedBody) !== chunkingOf(body) ? recutImageChunks(source, chunkingOf(body), missing)
    : streamedChunks(stream || createReadStream(file), installedBody.chunks, missing);

  const work = await mkdtemp(path.join(os.tmpdir(), "appmage-update-"));
  try {
    const assembled = path.join(work, `${id}-${target}.appmage`);
    const out = await open(assembled, "w", 0o600);
    let fetchedBytes = 0;
    let fetchedChunks = 0;
    let reusedBytes = 0;
    try {
      const head = Buffer.from(JSON.stringify(envelope));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(head.length);
      const header = Buffer.concat([MAGIC, length, head]);
      await writeAt(out, header, 0);
      const place = async (hash, block) => {
        const { size, offsets } = missing.get(hash);
        if (block.length !== size) throw problem("BAD_PACKAGE", "The update chunk has the wrong length.");
        for (const offset of offsets) await writeAt(out, block, header.length + offset);
        missing.delete(hash);
        return offsets.length * size;
      };
      for await (const [hash, block] of readable(local)) reusedBytes += await place(hash, block);
      let total = 0;
      for (const { size } of missing.values()) total += size;
      if (total) report?.("download", 0, total);
      for (const [hash, { size }] of missing) {
        const buffer = await reader.chunk(id, hash);
        if (!buffer) throw problem("NOT_FOUND", `The repository is missing a chunk of ${id} ${target}.`);
        if (createHash("sha256").update(buffer).digest("hex") !== hash) throw problem("BAD_PACKAGE", "A fetched chunk does not match its hash; nothing was installed.");
        await place(hash, buffer);
        fetchedBytes += size;
        fetchedChunks += 1;
        report?.("download", fetchedBytes, total);
      }
    } finally {
      await out.close();
    }
    report?.("verify");
    const verified = await verifyPackage(assembled);
    report?.("install");
    const installed = await installPackageFile({ home, file: assembled, verified, trust, publicStore: Boolean(storeEntry), policy, mounts, gate, ...(verity ? { verity } : {}) });
    return { id, updated: true, from: installedBody?.version || null, to: target, fullSize: body.image.size, fetchedBytes, fetchedChunks,
      reusedBytes, chunks: body.chunks.length, saved: body.image.size ? Math.round((1 - fetchedBytes / body.image.size) * 1000) / 10 : 0, ...installed };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
