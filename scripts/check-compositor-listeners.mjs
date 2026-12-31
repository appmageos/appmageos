#!/usr/bin/env node
// Our compositor plugins listen to wlroots only through wf::wl_listener_wrapper. It lets go when it is destroyed, or
// earlier with disconnect(). wlroots ends the whole compositor when somebody still listens to a part that it takes
// down, so a forgotten wl_listener made every sign-out end with an error. Fails on wl_signal_add() and on a
// wl_listener of its own. Run: node scripts/check-compositor-listeners.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = "subsystems/wayfire-remote/src";
const RAW = /\bwl_signal_add\s*\(|\bwl_listener\s+\w+\s*(?:[;{=[]|$)/;

/** The numbers of the lines that listen without the wrapper. */
export function rawListeners(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/\/\/.*$/gm, "");
  return code.split("\n").flatMap((line, index) => (RAW.test(line) ? [index + 1] : []));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = (await readdir(path.join(root, SOURCES), { recursive: true })).filter((file) => /\.(cpp|hpp|c|h)$/.test(file)).sort();
  const found = [];
  for (const file of files) {
    for (const line of rawListeners(await readFile(path.join(root, SOURCES, file), "utf8"))) found.push(`${SOURCES}/${file}:${line}`);
  }
  if (!files.length || found.length) {
    process.stderr.write(`${found.join("\n")}\ncheck-compositor-listeners: ${files.length ? "use wf::wl_listener_wrapper, and disconnect() in fini()" : "no sources found"}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-compositor-listeners: ok (${files.length} files)\n`);
}
