#!/usr/bin/env node
// A name that server code uses is imported, declared, or part of the runtime. A forgotten import is an error only when
// the line runs, and a catch around it hides it: App Center looked up the person's home with an execFileSync nobody
// imported, and quietly used another value for months. Fails the build, `just sync` and the full tests.
// A function that runs in a page (handed over as text) names what it takes from there: `// page-names: document window`
// anywhere in the file.
// Rule: project/docs/architecture/design/subsystems/web-runtime/app-spec.md, "Names are imported".
// Run: node scripts/check-undeclared-names.mjs
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverFiles } from "./check-child-environment.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = "subsystems/web-runtime";
const require = createRequire(path.join(root, web, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

/** What the language, Node and Bun give every module. */
export const RUNTIME = new Set(`
  globalThis undefined NaN Infinity arguments eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape
  Object Function Boolean Symbol Number BigInt Math Date String RegExp JSON Reflect Proxy Intl Atomics WebAssembly Iterator Temporal
  Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError SuppressedError DisposableStack AsyncDisposableStack
  Array ArrayBuffer SharedArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array
  Map Set WeakMap WeakSet WeakRef FinalizationRegistry Promise
  process Buffer global console queueMicrotask structuredClone performance crypto navigator fetch atob btoa
  setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate
  URL URLSearchParams URLPattern Headers Request Response FormData Blob File WebSocket EventSource AbortController AbortSignal Event EventTarget CustomEvent MessageEvent MessageChannel MessagePort BroadcastChannel DOMException
  TextEncoder TextDecoder TextEncoderStream TextDecoderStream CompressionStream DecompressionStream
  ReadableStream WritableStream TransformStream ByteLengthQueuingStrategy CountQueuingStrategy
  Crypto CryptoKey SubtleCrypto Performance PerformanceEntry PerformanceObserver
  Bun HTMLRewriter
`.trim().split(/\s+/u));

/** The names SOURCE uses and nobody declares: [{ line, name }], the first place of each. */
export function check(source) {
  const ast = parse(source, { sourceType: "module", errorRecovery: true, plugins: ["decorators-legacy"] });
  const pageNames = new Set([...source.matchAll(/\/\/ page-names: (.+)/gu)].flatMap((m) => m[1].trim().split(/\s+/u)));
  const found = [];
  traverse(ast, {
    Program(program) {
      for (const [name, node] of Object.entries(program.scope.globals)) {
        if (!RUNTIME.has(name) && !pageNames.has(name)) found.push({ line: node.loc.start.line, name });
      }
      program.stop();
    },
  });
  return found.sort((a, b) => a.line - b.line);
}

/** The server code of every app and of the session runtime, and the programs beside it. */
async function files() {
  const more = await Promise.all(["system-ui-server/src/bin", "system-ui-server/src/core", "whatsapp-bridge/src"].map(async (folder) => {
    const at = `${web}/apps/${folder}`;
    return (await readdir(path.join(root, at), { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && /\.m?js$/u.test(e.name) && !e.name.includes(".transpiled.") && !e.parentPath.includes("node_modules"))
      .map((e) => path.relative(root, path.join(e.parentPath, e.name)));
  }));
  return [...new Set([...await serverFiles(), ...more.flat()])].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const all = await files();
  let count = 0;
  for (const file of all) {
    for (const { line, name } of check(await readFile(path.join(root, file), "utf8"))) {
      count += 1;
      process.stderr.write(`${file}:${line}: ${name} is neither imported nor declared\n`);
    }
  }
  if (all.length < 100) { process.stderr.write("check-undeclared-names: the server code was not found\n"); process.exit(1); }
  if (count) { process.stderr.write(`check-undeclared-names: ${count} to fix\n`); process.exit(1); }
  process.stdout.write(`check-undeclared-names: ${all.length} files, every name is imported or declared\n`);
}
