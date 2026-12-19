// The Studio engine's fingerprint: one hash over the code that turns a document into pictures and sound (the
// compiler and plugins in engine/, the renderer in render/, the shared curves the preview also plays). A render made
// by different engine code than the committed one is not the video that was reviewed, so the gate refuses it.
// The file list and order are fixed here; `read(rel)` supplies the bytes, so the same function hashes the
// installed files, a working tree, or a commit (`git show <rev>:<path>`).
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENGINE_DIRS = Object.freeze(["src/server/engine", "src/server/render"]);
export const ENGINE_FILES = Object.freeze(["src/client/preview/curves.js"]);
const CODE = /\.(m?js|html|py)$/;
const SKIP = /\.transpiled\.mjs$/;

export const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Relative paths (from the Studio app folder) the fingerprint covers, from a recursive directory lister. */
export async function engineFiles(list = dir => listDir(path.join(STUDIO_ROOT, dir))) {
  const files = [...ENGINE_FILES];
  for (const dir of ENGINE_DIRS) for (const rel of await list(dir)) if (CODE.test(rel) && !SKIP.test(rel)) files.push(path.posix.join(dir, rel));
  return [...new Set(files)].sort();
}

async function listDir(abs, prefix = "") {
  const out = [];
  for (const e of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) out.push(...await listDir(path.join(abs, e.name), path.posix.join(prefix, e.name)));
    else out.push(path.posix.join(prefix, e.name));
  }
  return out;
}

/** sha256 (first 16 hex) over each file's path and bytes, in order. `read(rel)` -> Buffer|string|null (null: absent). */
export async function engineFingerprint({ files, read = rel => readFile(path.join(STUDIO_ROOT, rel)).catch(() => null) } = {}) {
  const list = files ?? await engineFiles();
  const hash = createHash("sha256");
  let count = 0;
  for (const rel of list) {
    const bytes = await read(rel);
    if (bytes === null || bytes === undefined) continue;
    hash.update(rel).update("\0").update(bytes).update("\0");
    count++;
  }
  return { hash: hash.digest("hex").slice(0, 16), files: count };
}
