import { describe, it, expect } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";

// tests/ -> system-ui-server -> apps -> web-runtime -> subsystems -> repo root. It said four
// levels until 2026-12-06, so every target folder was missing and the test scanned no file.
const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");

const TARGET_DIRECTORIES = [
  "subsystems/web-runtime/apps/system-ui-server/src/server/rpc",
  "subsystems/web-runtime/apps/system-ui-server/src/server/services",
  "subsystems/web-runtime/apps/system-ui-server/src/server/helpers/os-config",
  "subsystems/web-runtime/apps/whatsapp-bridge/src"
];

// Disallowed synchronous I/O operations
const DISALLOWED_PATTERNS = [
  /\bfs\.(readFileSync|writeFileSync|statSync|mkdirSync|unlinkSync|readdirSync|renameSync|copyFileSync|appendFileSync|accessSync|chmodSync|rmSync|truncateSync|openSync|closeSync|readSync|writeSync)\b/,
  /\b(execSync|spawnSync)\b/,
  // A sync child process parks the whole event loop until the child exits;
  // getCurrentUser() spawning `id -nG` per RPC stalled the session server for seconds.
  /\bexecFileSync\s*\(/
];
// A call that provably runs once (startup, or the first lookup before a cache) carries
// this marker with its reason on the same line; so does a deliberate memory-backed read
// (procfs, tmpfs) marked sync-ok:.
const SYNC_MARKERS = ["sync-once:", "sync-ok:"];

// Explicit allowlist for CLI scripts or static build tools
const ALLOWLISTED_FILES = new Set([
  "subsystems/web-runtime/apps/whatsapp-bridge/src/cli.js"
]);

async function getSourceFiles(dirPath) {
  const fullDir = path.join(REPO_ROOT, dirPath);
  const files = [];
  try {
    const entries = await fs.readdir(fullDir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(fullDir, ent.name);
      const relPath = path.relative(REPO_ROOT, fullPath);
      if (ent.isDirectory()) {
        const sub = await getSourceFiles(relPath);
        files.push(...sub);
      } else if (
        (ent.name.endsWith(".js") || ent.name.endsWith(".mjs")) &&
        !ent.name.endsWith(".transpiled.mjs") &&
        !ALLOWLISTED_FILES.has(relPath)
      ) {
        files.push(fullPath);
      }
    }
  } catch (error) {
    throw new Error(`no-sync-io: cannot scan ${dirPath} (${error.code || error.message}); a missing folder must fail, not pass`);
  }
  return files;
}

describe("Zero Blocking Synchronous I/O Invariant Test", () => {
  it("enforces that production runtime services and RPCs contain 0 blocking synchronous I/O calls", async () => {
    const violations = [];
    let scanned = 0;

    for (const targetDir of TARGET_DIRECTORIES) {
      const files = await getSourceFiles(targetDir);
      scanned += files.length;
      for (const file of files) {
        const content = await fs.readFile(file, "utf8");
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();
          if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) {
            continue;
          }
          // Ignore identifiers or comments matching historySync / adaptiveSync
          if (
            line.includes("historySync") ||
            line.includes("SyncMessage") ||
            line.includes("adaptiveSync") ||
            line.includes("Adaptive Sync") ||
            line.includes("getSettingsForUserSync")
          ) {
            continue;
          }

          if (SYNC_MARKERS.some((marker) => lines[i].includes(marker))) continue;
          for (const pattern of DISALLOWED_PATTERNS) {
            if (pattern.test(line)) {
              const rel = path.relative(REPO_ROOT, file);
              violations.push(`${rel}:${i + 1} -> ${line}`);
            }
          }
        }
      }
    }

    expect(scanned).toBeGreaterThan(50);
    expect(violations).toEqual([]);
  });
});
