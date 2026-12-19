#!/usr/bin/env node
// Detects `.getService(...)` calls that don't compose safely now that
// ServiceRegistry.getService() is async (see
// project/docs/architecture/specs/lazy-service-loader-and-sub-second-desktop-boot.md).
// A call is FLAGGED unless it is one of:
//   - preceded by `await`
//   - the start of a `return` statement (the async wrapper's own caller awaits it)
//   - immediately chained with `.then(` / `.catch(` (already promise-aware)
//   - guarded by a `typeof X.then === 'function'` check (defensive dual-mode code)
//   - inside a `//` line comment or a `*`-prefixed block-comment line
// This is a heuristic line-level scan, not a parser -- it catches the
// mistake class that actually broke wakeword/avatar and a notification
// path this session (assigning the Promise, then accessing a property on
// it synchronously), not every conceivable construct.
const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");

import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";

const roots = [
  "subsystems/web-runtime/apps/user-session-server/src",
  "subsystems/web-runtime/apps/system-ui-server/src/server",
];
const skipExt = new Set([".mjs"]); // .transpiled.mjs is generated -- fix the .js source instead
const findings = [];

async function walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile() && extname(entry.name) === ".js" && !entry.name.includes(".test.")) files.push(path);
  }
  return files;
}

function isSafe(line, windowBefore, windowAfter) {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*")) return true;
  if (/\bgetService\(\s*\)/.test(line)) return true; // no-arg mention -- prose/docstring, not a real call
  if (/\bawait\b[^;]*\.getService\(/.test(line)) return true;
  if (/\breturn\b[^;]*\.getService\(/.test(line) || /=>\s*this\.\w+\.getService\(/.test(line)) return true;
  // `.then(`/`.catch(` must chain DIRECTLY onto the getService(...) call
  // (only whitespace/newlines in between, or a Promise.resolve(...) wrapper
  // around it) -- NOT merely appear somewhere later in the statement.
  // `getService(X).someOtherMethod(...).catch(...)` is the actual bug (a
  // method invoked directly on the Promise); it must still be flagged even
  // though a `.catch(` appears nearby.
  const joined = [line, ...windowAfter].join("\n");
  const directChain = /getService\([^)]*\)\s*\)?\s*\.\s*(then|catch)\s*\(/;
  if (directChain.test(joined)) {
    // Confirm nothing else is chained between the getService(...) call and
    // the then/catch -- e.g. reject "getService(X).addNotification(...).catch(...)".
    const afterCall = joined.slice(joined.indexOf(line.match(/getService\([^)]*\)/)?.[0] ?? "getService(") + (line.match(/getService\([^)]*\)/)?.[0]?.length ?? 0));
    if (/^\s*\)?\s*\.\s*(then|catch)\s*\(/.test(afterCall)) return true;
  }
  const typeofGuard = /typeof\s+\w+\s*\.then\s*===\s*['"]function['"]/;
  if ([line, ...windowBefore, ...windowAfter].some(l => typeofGuard.test(l))) return true;
  // A bare `getService(name)` inside ServiceRegistry.js itself is the
  // implementation, not a caller.
  if (/^\s*(async\s+)?getService\s*\(/.test(trimmed)) return true;
  return false;
}

async function main() {
  const files = (await Promise.all(roots.map(walk))).flat();
  for (const file of files) {
    if (skipExt.has(extname(file))) continue;
    const source = await readFile(file, "utf8");
    const lines = source.split("\n");
    lines.forEach((line, i) => {
      if (!/\.getService\(/.test(line)) return;
      const windowBefore = lines.slice(Math.max(0, i - 2), i);
      const windowAfter = lines.slice(i + 1, i + 4);
      if (isSafe(line, windowBefore, windowAfter)) return;
      findings.push({ file, line: i + 1, text: line.trim() });
    });
  }

  if (findings.length === 0) {
    print("check-getservice-await: 0 unsafe .getService() call sites found.");
    return;
  }

  print(`check-getservice-await: ${findings.length} potentially unsafe .getService() call site(s):\n`);
  for (const f of findings) {
    print(`  ${f.file}:${f.line}: ${f.text}`);
  }
  print("\ngetService() is async (single-flight lazy loader) -- a call that isn't");
  print("awaited, returned directly, or .then()-chained silently receives a");
  print("Promise instead of the service instance. This exact mistake broke");
  print("wakeword/avatar state (WakeWordRpc.js) and a notification path");
  print("(TaskRunnerService.js) on 2026-09-02 -- optional chaining (`x?.foo()`)");
  print("makes it fail SILENTLY (undefined) rather than throw, so it won't show");
  print("up in normal testing. Fix each site, or if it's a genuine false");
  print("positive, tighten isSafe() in this script rather than ignoring it.");
  process.exitCode = 1;
}

main();
