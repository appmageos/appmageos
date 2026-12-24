// Lets a test do something right before a chosen file-system call (node:fs/promises) of the code under test.
// Import it before that code: named imports from node:fs/promises are bound when a module is loaded.
import { mock } from "bun:test";
import fs from "node:fs";

let watcher = null;
for (const [name, real] of Object.entries(fs.promises)) {
  if (typeof real === "function") fs.promises[name] = function step(...args) { watcher?.(name, args); return real.apply(fs.promises, args); };
}
mock.module("node:fs/promises", () => ({ ...fs.promises, default: fs.promises }));

/** Calls `watch(number, name)` before each file-system call from now on, until the returned function is called. */
export function atEachFileStep(watch) {
  let number = 0;
  watcher = (name) => { const now = watcher; watcher = null; try { watch(number += 1, name); } finally { watcher = now; } };
  return () => { watcher = null; return number; };
}
