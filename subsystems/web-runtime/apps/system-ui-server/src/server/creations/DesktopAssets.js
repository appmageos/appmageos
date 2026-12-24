// Private desktop metadata points to one verified asset. Only the signed
// Store installer can publish. Listing needs no session-agent requests.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { deflateRaw } from "node:zlib";
import { Logger, withFileLock, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

const digest = data => createHash("sha256").update(data).digest("hex");
const invalid = () => Object.assign(new Error("The installed desktop asset is invalid."), { code: "BAD_PACKAGE" });
const limit = 256 * 1024;

// A test VM's two-account Btrfs trials broke even or lost space around 8 KiB.
// Estimate just once at install. Allow for two retained theme summaries.
// This heuristic never gates installation or the ability to read old grants.
const compress = promisify(deflateRaw);
const minimumSavings = 12 * 1024;
async function eligible(source) {
  if (!source || !source.data.length || source.data.length > limit) return false;
  const { data, signed, summary } = source;
  if (!signed || signed[1] !== digest(data) || signed[2] !== data.length) throw invalid();
  if (data.length < minimumSavings) return false;
  const stored = (await compress(data)).length;
  if (stored < minimumSavings) return false;
  if (!summary) return true;
  const retained = (await compress(JSON.stringify(summary))).length;
  return stored - 2 * retained >= minimumSavings;
}

function request(operation, kind, id, ref) {
  const { generation, sha256, verityDigest, size } = ref;
  if (ref.assetKind !== kind || ref.id !== id || !Number.isSafeInteger(size) || size < 1 || size > limit ||
      !/^[a-f0-9]{32}$/u.test(generation) || !/^[a-f0-9]{64}$/u.test(sha256) || !/^[a-f0-9]{64}$/u.test(verityDigest)) throw invalid();
  return { operation, assetKind: kind, id, generation, sha256, verityDigest, size, slot: 1 };
}

export async function readDesktopAsset(packages, kind, id, ref) {
  const payload = request("verify", kind, id, ref);
  const data = Buffer.alloc(payload.size);
  let offset = 0;
  for await (const block of packages.mounts().readImage(payload)) {
    if (block.length > data.length - offset) throw invalid();
    data.set(block, offset);
    offset += block.length;
  }
  if (offset !== data.length || digest(data) !== payload.sha256) throw invalid();
  return data.toString("utf8");
}

async function readOptional(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// The marker lives in the installed theme or extension manifest. A pending
// transaction is independent of that folder so interrupted removal can retry.
export async function changeDesktopAsset({ packages, kind, id, marker, source }, commit) {
  if (!packages) {
    if (source) throw invalid();
    return commit(null);
  }
  const pattern = kind === "theme" ? /^[a-z0-9][a-z0-9.-]{1,63}$/u : /^[a-z0-9][a-z0-9-]{1,47}$/u;
  if (!["widget", "applet", "theme"].includes(kind) || typeof id !== "string" || !pattern.test(id)) throw invalid();
  const root = path.join(packages.dataHome(), "appmage", "store", "assets");
  const journal = path.join(root, kind + "-" + id + ".json");
  return withFileLock(marker, async () => {
    const current = async () => (await readOptional(marker))?.appmageAsset || null;
    const reconcile = async refs => {
      const live = await current();
      for (const ref of refs) {
        if (live?.generation !== ref.generation) await packages.mounts().content(request("retire", kind, id, ref));
      }
      await rm(journal, { force: true });
    };
    const pending = await readOptional(journal);
    if (pending) await reconcile(pending);
    const prior = await current();
    if (prior && prior.assetKind !== kind) throw Object.assign(new Error("Another kind of desktop content owns this ID."), { code: "ID_TAKEN" });
    const refs = prior ? [prior] : [];
    let next = null;
    let staging;
    try {
      if (await eligible(source)) {
        const { data, signed: [, sha256] } = source;
        const generation = randomUUID().replaceAll("-", "");
        await mkdir(root, { recursive: true, mode: 0o700 });
        const dir = path.join(root, generation);
        await mkdir(dir, { mode: 0o700 });
        staging = dir;
        const file = path.join(staging, "payload");
        await writeFile(file, data, { mode: 0o600, flag: "wx" });
        // Root1 verifies the package's signature itself before it keeps the content for the device.
        await writeFile(path.join(staging, "package.json"), JSON.stringify(source.envelope), { mode: 0o600, flag: "wx" });
        try {
          const verityDigest = await packages.verity().enable(file);
          next = { assetKind: kind, id, generation, size: data.length, sha256, verityDigest };
          const publish = request("publish", kind, id, next);
          await writeJsonAtomic(journal, [...refs, next]);
          refs.push(next);
          await packages.mounts().content(publish);
        } catch (error) {
          if (!["NO_ACCOUNT", "PRIVATE_ONLY", "VERITY_UNSUPPORTED"].includes(error.code)) throw error;
          if (next) refs.pop();
          next = null;
        }
      }
      if (!next && prior) await writeJsonAtomic(journal, refs);
      if (!next && !prior && staging) await rm(journal, { force: true });
      return await commit(next);
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
      // A failed retirement must not undo a successful marker change or
      // hide the original publication error. Retry before the next mutation.
      if (refs.length) await reconcile(refs).catch(error => {
        Logger.getLogger("os-core", "DesktopAssets").warn("Desktop asset cleanup pending", { kind, id, code: error.code });
      });
    }
  });
}
