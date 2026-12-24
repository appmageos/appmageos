// The one package format for every kind (app, web app, widget, applet, theme,
// experience): a signed, read-only EROFS image per version.
//
// A `.appmage` file is
//   "APPMAGE1"                 8 bytes, the format marker
//   <length>                   4 bytes, big-endian: the envelope's size
//   <envelope>                 UTF-8 JSON { body, signature }
//   <image>                    the EROFS image, to the end of the file
//
// `body` (what the signature covers, as canonical JSON: keys sorted) holds the manifest,
// every file's content hash, the image's hash, size and fs-verity digest (FsVerity.js), the image's content-defined chunk
// index (for diff updates, AppUpdates.js) and the publisher's ed25519 public key. The image
// hash is in the body, so the signature covers every byte. `signature` is base64 ed25519 over
// "appmage-package:v1\n" + canonical(body), or null for an unsigned developer package.
//
// Builds are reproducible: the same files give the same image and chunks byte for byte (fixed
// timestamps, root ownership, a UUID derived from the id, normalised modes, sorted order). That
// is what keeps an update small: only the chunks a change touched differ.
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { access, chmod, constants, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { fsverityDigest, fsverityDigestOfFile } from "./FsVerity.js";
import { readPackageIcon } from "./AppIcons.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

const execFileAsync = promisify(execFile);

export const MAGIC = Buffer.from("APPMAGE1", "ascii");
export const FORMAT = 1;
export const SIGNING_CONTEXT = "appmage-package:v1\n";
export const ROTATION_CONTEXT = "appmage-key-rotation:v1\n";
const MAX_ENVELOPE = 16 * 1024 * 1024;
export const MAX_IMAGE = 2 * 1024 * 1024 * 1024;
export function packageByteLimit(imageSize) {
  const size = Number.isSafeInteger(imageSize) && imageSize > 0 ? Math.min(imageSize, MAX_IMAGE) : MAX_IMAGE;
  return MAGIC.length + 4 + MAX_ENVELOPE + size;
}
const EROFS_MAGIC = 0xe0f5e1e2;
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const SKIP = /(^|\/)(node_modules|\.git|artifacts)(\/|$)/u;
export const MKFS_CANDIDATES = ["/usr/bin/mkfs.erofs", "/usr/local/bin/mkfs.erofs", "/usr/sbin/mkfs.erofs"];

const problem = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });

/** JSON with sorted keys: one byte sequence per value, so a signature is stable. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export const keyIdOf = (publicRaw) => sha256(Buffer.from(publicRaw, "base64")).slice(0, 32);
export const publicKeyObject = (publicRaw) => createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicRaw, "base64")]), format: "der", type: "spki" });

export function signBody(body, privateKey) {
  return sign(null, Buffer.from(SIGNING_CONTEXT + canonical(body)), privateKey).toString("base64");
}

/** True when `signature` is the body's publisher key signing exactly this body. */
export function verifyBody(body, signature) {
  try {
    if (!body?.publisher?.key || typeof signature !== "string") return false;
    if (keyIdOf(body.publisher.key) !== body.publisher.keyId) return false;
    return verify(null, Buffer.from(SIGNING_CONTEXT + canonical(body)), publicKeyObject(body.publisher.key), Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/**
 * Managed signing: a store-distributed body names the store key as publisher and keeps
 * the original upload signature as provenance. True when the original publisher's key signed this
 * exact body (with its own key as publisher and without the provenance block).
 */
export function verifyProvenance(body) {
  const origin = body?.provenance;
  if (!origin?.publisher?.key || typeof origin.signature !== "string") return false;
  const { provenance: _omitted, ...rest } = body;
  return verifyBody({ ...rest, publisher: origin.publisher }, origin.signature);
}

/** A key rotation: the old key signs "this id now continues under this new key". */
export function signRotation({ id, newKey }, oldPrivateKey) {
  return sign(null, Buffer.from(`${ROTATION_CONTEXT}${id}\n${newKey}`), oldPrivateKey).toString("base64");
}

export function verifyRotation({ id, oldKey, newKey, signature }) {
  try {
    return verify(null, Buffer.from(`${ROTATION_CONTEXT}${id}\n${newKey}`), publicKeyObject(oldKey), Buffer.from(String(signature), "base64"));
  } catch {
    return false;
  }
}

// ── content-defined chunking (gear hash, FastCDC-style normalised boundaries) ──
// The same bytes always cut at the same places, also after an insertion earlier in the image,
// so a v1 -> v2 update fetches only the chunks whose bytes changed.
export const CHUNK = Object.freeze({ min: 4 * 1024, avg: 16 * 1024, max: 64 * 1024 });
const GEAR = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) table[i] = createHash("sha256").update(`appmage-gear-${i}`).digest().readUInt32BE(0);
  return table;
})();
// A gear hash's high bits depend on the last 32 bytes (its low bits only on the last few), so the
// masks test high bits: 16 before the average size (rarely cut), 12 after it (soon cut).
const MASK_SMALL = 0xffff0000 >>> 0;
const MASK_LARGE = 0xfff00000 >>> 0;

/** Cut points of one buffer: [[offset, size], ...]. */
export function chunkBoundaries(buffer, { min = CHUNK.min, avg = CHUNK.avg, max = CHUNK.max } = {}) {
  const out = [];
  let start = 0;
  const length = buffer.length;
  while (start < length) {
    const remaining = length - start;
    if (remaining <= min) { out.push([start, remaining]); break; }
    const end = Math.min(start + max, length);
    const normal = Math.min(start + avg, end);
    let h = 0;
    let i = start + min;
    let cut = end;
    for (; i < normal; i += 1) {
      h = ((h << 1) + GEAR[buffer[i]]) >>> 0;
      if ((h & MASK_SMALL) === 0) { cut = i + 1; break; }
    }
    if (cut === end && i >= normal) {
      for (; i < end; i += 1) {
        h = ((h << 1) + GEAR[buffer[i]]) >>> 0;
        if ((h & MASK_LARGE) === 0) { cut = i + 1; break; }
      }
    }
    out.push([start, cut - start]);
    start = cut;
  }
  return out;
}

// ── which chunking an image uses (body.chunking; absent = "cdc-v1", every package before 2026-12-07) ──
// EROFS lays out everything -- metadata and each file's lz4hc clusters -- in 4 KiB blocks, so a
// small change rewrites a few blocks and leaves the rest byte-identical, wherever they now sit.
// Content-defined chunks of 4-64 KiB put a whole small image in one or two chunks: a one-line
// change in a 12 KiB app fetched all of it. Images up to SMALL_IMAGE are cut at every block
// instead (a one-line change fetches 2-3 blocks); larger ones keep content-defined chunks, whose
// index stays small. The index is self-describing ([sha256, size] in order), so a device reads
// either kind, and the updater cuts the installed image the way the update is cut (AppUpdates).
export const CHUNKING = Object.freeze({ cdc: "cdc-v1", block: "block-4k" });
export const BLOCK = 4096;
export const SMALL_IMAGE = 2 * 1024 * 1024; // 512 entries (about 37 KB of index) at most

/** The chunking a new image of `size` bytes gets. */
export function chunkingFor(size) {
  return size <= SMALL_IMAGE ? CHUNKING.block : CHUNKING.cdc;
}

/** The chunking a package body declares (old packages declare none: content-defined). */
export function chunkingOf(body) {
  return body?.chunking === CHUNKING.block ? CHUNKING.block : CHUNKING.cdc;
}

/** Cut points of one buffer for a chunking: [[offset, size], ...]. */
export function chunkBoundariesFor(buffer, chunking = chunkingFor(buffer.length)) {
  if (chunking !== CHUNKING.block) return chunkBoundaries(buffer);
  const out = [];
  for (let offset = 0; offset < buffer.length; offset += BLOCK) out.push([offset, Math.min(BLOCK, buffer.length - offset)]);
  return out;
}

/** The chunk index of an image: [[sha256, size], ...] in order. */
export function chunkIndex(buffer, chunking = chunkingFor(buffer.length)) {
  return chunkBoundariesFor(buffer, chunking).map(([offset, size]) => [sha256(buffer.subarray(offset, offset + size)), size]);
}

// ── building ──
export async function findMkfs(candidates = MKFS_CANDIDATES) {
  for (const file of candidates) {
    if (await access(file, constants.X_OK).then(() => true, () => false)) return file;
  }
  throw problem("EROFS_UNAVAILABLE", "mkfs.erofs (erofs-utils) is not installed, so packages can't be built on this machine.");
}

/** Refuses a folder too large to package, before anything is read into memory or copied. */
async function checkFolderSize(folder) {
  let left = MAX_IMAGE;
  const walk = async (dir, rel) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (SKIP.test(relPath)) continue;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relPath);
      else if (entry.isFile() && (left -= (await lstat(path.join(dir, entry.name))).size) < 0) throw problem("PACKAGE_TOO_LARGE", "The folder holds more than 2 GiB.");
    }
  };
  await walk(folder, "");
}

/** Copy `folder` into `stage` with normalised modes; returns [[relPath, sha256, size], ...] sorted. */
async function stageFiles(folder, stage) {
  const files = [];
  const walk = async (dir, rel) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (SKIP.test(relPath)) continue;
      const source = path.join(dir, entry.name);
      const target = path.join(stage, relPath);
      const info = await lstat(source);
      if (info.isSymbolicLink()) throw problem("INVALID_PACKAGE", `${relPath} is a symbolic link; a package holds only its own files.`);
      if (info.isDirectory()) {
        await mkdir(target, { mode: 0o755 });
        await chmod(target, 0o755);
        await walk(source, relPath);
      } else if (info.isFile()) {
        const data = await readFile(source);
        await writeFile(target, data);
        await chmod(target, info.mode & 0o111 ? 0o755 : 0o644);
        files.push([relPath, sha256(data), data.length]);
      }
    }
  };
  await walk(folder, "");
  return files;
}

/** A UUID derived from the id, so two builds of one app have the same superblock. */
const uuidFor = (id) => {
  const h = sha256(`appmage-image-uuid:${id}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/**
 * Build `<out>/<id>-<version>.appmage` from a folder.
 * @param {{ folder: string, out: string, id: string, kind: string, name: string, version: string,
 *   manifest: object, signer?: { privateKey: import("node:crypto").KeyObject, publicRaw: string } | null,
 *   rotation?: object, mkfs?: string }} input
 */
export async function buildPackage({ folder, out, id, kind, name, version, manifest, signer = null, rotation, mkfs }) {
  const tool = mkfs || await findMkfs();
  const work = await mkdtemp(path.join(os.tmpdir(), "appmage-pack-"));
  try {
    const stage = path.join(work, "root");
    await mkdir(stage, { mode: 0o755 });
    await chmod(stage, 0o755);
    await checkFolderSize(folder);
    const files = await stageFiles(folder, stage);
    if (!files.length) throw problem("INVALID_PACKAGE", "The package has no files.");
    // The app's own icon file, in the signed envelope too, so installers and the store read it
    // without mounting the image (AppIcons.js). Absent when app.json names no icon file.
    const icon = await readPackageIcon(folder, manifest);
    const image = path.join(work, "image.erofs");
    // lz4hc per file (EROFS never compresses across files), fixed time and owner, no xattrs.
    await execFileAsync(tool, ["-zlz4hc", "-T0", "--all-root", `-U${uuidFor(id)}`, "-x-1", "--quiet", image, stage], { env: childEnvironment(), timeout: 300000 });
    const bytes = await readFile(image);
    if (bytes.length > MAX_IMAGE) throw problem("PACKAGE_TOO_LARGE", "The image is larger than 2 GiB.");
    const publisher = signer ? { key: signer.publicRaw, keyId: keyIdOf(signer.publicRaw), ...(signer.name ? { name: signer.name } : {}) } : null;
    const body = {
      format: FORMAT, id, kind, name, version: String(version), manifest, files,
      image: { fs: "erofs", compression: "lz4hc", sha256: sha256(bytes), size: bytes.length, verityDigest: fsverityDigest(bytes) },
      // Declared only when not the original kind, so content-defined bodies stay as before.
      chunks: chunkIndex(bytes, chunkingFor(bytes.length)), ...(chunkingFor(bytes.length) === CHUNKING.block ? { chunking: CHUNKING.block } : {}),
      publisher, ...(rotation ? { rotation } : {}), ...(icon ? { icon } : {}),
    };
    const envelope = Buffer.from(JSON.stringify({ body, signature: signer ? signBody(body, signer.privateKey) : null }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length);
    await mkdir(out, { recursive: true, mode: 0o700 });
    const file = path.join(out, `${id}-${version}.appmage`);
    await writeFile(`${file}.tmp`, Buffer.concat([MAGIC, length, envelope, bytes]), { mode: 0o644 });
    await rename(`${file}.tmp`, file);
    return { file, size: (await stat(file)).size, imageSize: bytes.length, imageSha256: body.image.sha256, chunks: body.chunks.length,
      files: files.length, signed: Boolean(signer), keyId: publisher?.keyId || null };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// ── reading ──
/** The envelope and where the image starts, without reading the image. */
export async function readEnvelope(file) {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    if (bytesRead < 12 || !head.subarray(0, 8).equals(MAGIC)) throw problem("INVALID_PACKAGE", "This is not an AppMageOS package (.appmage).");
    const length = head.readUInt32BE(8);
    if (!length || length > MAX_ENVELOPE) throw problem("INVALID_PACKAGE", "The package header is damaged.");
    const json = Buffer.alloc(length);
    const read = await handle.read(json, 0, length, 12);
    if (read.bytesRead !== length) throw problem("INVALID_PACKAGE", "The package is cut short.");
    let envelope;
    try { envelope = JSON.parse(json.toString("utf8")); } catch { throw problem("INVALID_PACKAGE", "The package header is not valid JSON."); }
    if (!envelope?.body || envelope.body.format !== FORMAT) throw problem("INVALID_PACKAGE", "Unknown package format version.");
    const { size } = await handle.stat();
    return { envelope, imageOffset: 12 + length, imageSize: size - 12 - length };
  } finally {
    await handle.close();
  }
}

/**
 * Check a package file: format, image hash and size, EROFS superblock, signature.
 * Returns { body, signature, signed, valid, imageOffset }. A bad signature or hash throws;
 * an unsigned package returns signed:false (the installer decides).
 */
export async function verifyPackage(file) {
  const { envelope, imageOffset, imageSize } = await readEnvelope(file);
  const { body, signature } = envelope;
  if (!body.image || imageSize !== body.image.size) throw problem("BAD_PACKAGE", "The image size does not match the package header: the file is damaged or was changed.");
  if (imageSize > MAX_IMAGE) throw problem("PACKAGE_TOO_LARGE", "The image is larger than 2 GiB.");
  const hash = createHash("sha256");
  await pipeline(createReadStream(file, { start: imageOffset }), hash);
  if (hash.digest("hex") !== body.image.sha256) throw problem("BAD_PACKAGE", "The image does not match its hash: the file is damaged or was changed after signing.");
  const handle = await open(file, "r");
  try {
    const sb = Buffer.alloc(4);
    await handle.read(sb, 0, 4, imageOffset + 1024);
    if (sb.readUInt32LE(0) !== EROFS_MAGIC) throw problem("BAD_PACKAGE", "The image is not an EROFS file system.");
  } finally {
    await handle.close();
  }
  if (!/^[0-9a-f]{64}$/u.test(String(body.image.verityDigest || ""))
    || (await fsverityDigestOfFile(file, { start: imageOffset, size: imageSize })) !== body.image.verityDigest) {
    throw problem("BAD_PACKAGE", "The image's fs-verity digest does not match the package header.");
  }
  if (!Array.isArray(body.chunks) || body.chunks.reduce((sum, [, size]) => sum + size, 0) !== imageSize) throw problem("BAD_PACKAGE", "The chunk index does not cover the image.");
  if (signature === null || signature === undefined) {
    if (body.publisher) throw problem("BAD_SIGNATURE", "The package names a publisher but carries no signature.");
    return { body, signature: null, signed: false, imageOffset };
  }
  if (!verifyBody(body, signature)) throw problem("BAD_SIGNATURE", "The signature does not match: the package was changed after signing, or was not signed by the key it names.");
  return { body, signature, signed: true, imageOffset };
}

/** Write the image part of a package to `target` (0600), checking its hash on the way. */
export async function extractImage(file, imageOffset, target, expectedSha) {
  const hash = createHash("sha256");
  const tmp = `${target}.tmp`;
  const out = createWriteStream(tmp, { mode: 0o600 });
  const input = createReadStream(file, { start: imageOffset });
  input.on("data", (chunk) => hash.update(chunk));
  await pipeline(input, out);
  if (hash.digest("hex") !== expectedSha) {
    await rm(tmp, { force: true });
    throw problem("BAD_PACKAGE", "The image changed while it was being installed.");
  }
  await rename(tmp, target);
}

export { sha256 };
