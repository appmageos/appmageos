// People name folders and files, not paths ("my AppMageTest folder"). When a path the
// Assistant tries does not exist, look under home for that name: one match is used (and said),
// several are listed so the next call is the right one. Bounded and hidden-folder free.
import fs from "node:fs/promises";
import path from "node:path";

const SKIP = new Set(["node_modules", "snap", ".cache"]);

/** Paths under homeDir whose basename matches name (case-insensitive), breadth first. */
export async function findByName(homeDir, name, { kind = "any", maxDepth = 4, maxDirs = 3000, limit = 5 } = {}) {
  const want = String(name || "").replace(/[/\\]+$/u, "").split(/[/\\]/u).pop().toLowerCase();
  if (!want || want === "." || want === "..") return [];
  const found = [];
  let queue = [{ dir: homeDir, depth: 0 }], seen = 0;
  while (queue.length && found.length < limit && seen < maxDirs) {
    const next = [];
    for (const { dir, depth } of queue) {
      if (++seen > maxDirs) break;
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        const fits = kind === "any" || (kind === "directory" ? e.isDirectory() : e.isFile());
        if (fits && e.name.toLowerCase() === want) found.push(full);
        if (e.isDirectory() && depth + 1 < maxDepth) next.push({ dir: full, depth: depth + 1 });
      }
    }
    queue = next;
  }
  return found.slice(0, limit);
}
