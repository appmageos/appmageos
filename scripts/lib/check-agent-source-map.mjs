import { readFile, realpath, stat, readdir } from "node:fs/promises";
import path from "node:path";

const MAX_SOURCE_BYTES = 1024 * 1024;
const isInside = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
const safeRelative = value => typeof value === "string" && value.length > 0
  && !path.isAbsolute(value) && !value.includes("\\") && !value.includes("\0")
  && !value.split("/").includes("..");

async function containsSource(directory, budget = { remaining: 512 }, depth = 0) {
  if (depth > 8) return false;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (--budget.remaining < 0) throw new Error("source directory scan exceeded its bound; choose a narrower source path");
    if (["node_modules", ".git", ".runtime"].includes(entry.name) || entry.isSymbolicLink()) continue;
    if (entry.isFile() && /\.(?:js|mjs|json|md|ts|rs|py|sh|html|css)$/u.test(entry.name)) return true;
    if (entry.isDirectory() && await containsSource(path.join(directory, entry.name), budget, depth + 1)) return true;
  }
  return false;
}

export async function validateAgentSourceMap(manifest, repositoryRoot) {
  const errors = [];
  const canonicalRepository = await realpath(repositoryRoot);
  const roots = new Map();
  for (const root of manifest.sourceRoots || []) {
    if (!root?.id || roots.has(root.id)) {
      errors.push(`duplicate or missing source root id '${root?.id || ""}'`);
      continue;
    }
    if (!safeRelative(root.repositoryPath)) {
      errors.push(`source root '${root.id}' has unsafe repositoryPath`);
      continue;
    }
    try {
      const canonical = await realpath(path.join(canonicalRepository, root.repositoryPath));
      if (!isInside(canonicalRepository, canonical) || !(await stat(canonical)).isDirectory()) throw new Error("not a repository directory");
      roots.set(root.id, canonical);
    } catch (error) {
      errors.push(`source root '${root.id}' repositoryPath is missing or escapes the repository: ${error.message}`);
    }
  }
  for (const topic of manifest.topics || []) {
    for (const source of topic.sources || []) {
      const root = roots.get(source.root);
      if (!root || !safeRelative(source.path)) continue;
      try {
        const canonical = await realpath(path.join(root, source.path));
        if (!isInside(root, canonical)) throw new Error("path escapes declared source root");
        const info = await stat(canonical);
        if (!info.isFile() && !info.isDirectory()) throw new Error("not a regular file or directory");
        if (info.isDirectory() && !await containsSource(canonical)) throw new Error("directory contains no source files");
        if (!Array.isArray(source.symbols) || source.symbols.length === 0) continue;
        if (!info.isFile() || info.size > MAX_SOURCE_BYTES) throw new Error("named symbols require a bounded regular source file");
        const tokens = new Set((await readFile(canonical, "utf8")).match(/[A-Za-z_$][A-Za-z0-9_$]*/gu) || []);
        for (const symbol of source.symbols) {
          if (typeof symbol !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(symbol) || !tokens.has(symbol)) {
            errors.push(`topic '${topic.id}' source '${source.path}' has missing or invalid symbol '${symbol}'`);
          }
        }
      } catch (error) {
        errors.push(`topic '${topic.id}' source '${source.path}' is missing or unsafe: ${error.message}`);
      }
    }
  }
  return errors;
}
