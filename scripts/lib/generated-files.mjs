// The files `just agent-catalogue` generates: how --check reads each one, and which ones a write changed.
// --check compares the working tree; --check --staged compares what is staged for the commit (2026-12-11: the
// catalogue was committed and application-backends.generated.js was not, twice, and the working-tree check said
// "current" both times).
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const changedGenerated = [];

/** The file as the check sees it: the working tree, or with staged the index ("" when missing). */
export async function currentGenerated(root, file, { staged = false } = {}) {
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
  if (!staged) return readFile(path.join(root, rel), "utf8").catch(() => "");
  return run("git", ["show", `:${rel}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).then(r => r.stdout, () => "");
}

/** Notes a written file whose text changed, for the write's closing list of files to stage. */
export async function noteGenerated(root, file, text) {
  const before = await readFile(path.resolve(root, file), "utf8").catch(() => "");
  if (before !== text) changedGenerated.push(path.relative(root, path.resolve(root, file)).split(path.sep).join("/"));
}

/**
 * `--check --staged` generates from the staged sources, not only compares the staged outputs (2026-12-11: the
 * catalogue checked against output generated from the working tree took an uncommitted Browser parameter). The index
 * is checked out into a temporary tree (git checkout-index), each node_modules folder beside a tracked folder is linked
 * in, and `script` runs there with `args` (its plain --check, which then reads that tree). git commands in it see the
 * real index (GIT_DIR, GIT_WORK_TREE). Resolves the script's exit code; the tree is removed afterwards.
 */
export async function checkInIndexTree(root, script, args = [], { env = {}, stdio = "inherit" } = {}) {
  const { mkdtemp, rm, symlink, access } = await import("node:fs/promises");
  const { spawn } = await import("node:child_process");
  const os = await import("node:os");
  const tree = await mkdtemp(path.join(os.tmpdir(), "appmage-index-"));
  try {
    await run("git", ["checkout-index", "-a", `--prefix=${tree}/`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    const files = (await run("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\0").filter(Boolean);
    const dirs = new Set([""]);
    for (const f of files) { let d = path.posix.dirname(f); while (d && d !== "." && !dirs.has(d)) { dirs.add(d); d = path.posix.dirname(d); } }
    for (const d of dirs) {
      const from = path.join(root, d, "node_modules");
      if (await access(from).then(() => true, () => false)) await symlink(from, path.join(tree, d, "node_modules")).catch(() => {});
    }
    const gitDir = (await run("git", ["rev-parse", "--absolute-git-dir"], { cwd: root })).stdout.trim();
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(tree, script), ...args], { cwd: tree, stdio,
        env: { ...process.env, ...env, APPMAGE_INDEX_TREE: tree, GIT_DIR: gitDir, GIT_WORK_TREE: tree } });
      child.on("error", reject);
      child.on("close", code => resolve(code ?? 1));
    });
  } finally { await rm(tree, { recursive: true, force: true }); }
}
