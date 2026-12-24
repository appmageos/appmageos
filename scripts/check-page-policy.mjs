#!/usr/bin/env node
// The content policy of the first-party pages (system-ui-server/src/client/index.html): no inline script
// but the page's own, no event handler attribute, no plug-in, no other base address, forms and frames
// only of this computer. This check fails when the policy in the page is not the one below, or an inline
// script changed without its hash. `--write` updates the page.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../subsystems/web-runtime/apps/system-ui-server/src/client/index.html");
const META = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/u;

export const inlineScripts = (html) => [...html.replace(/<!--[\s\S]*?-->/gu, "").matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gu)].map((m) => m[1]);

export function pagePolicy(html) {
  const hashes = inlineScripts(html).map((text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`);
  return [
    // 'unsafe-eval': `os-cfg ui eval`, the calculator, layout expressions and WebAssembly (Office) need it.
    // Markup alone can't reach it.
    `script-src 'self' 'unsafe-eval' ${hashes.join(" ")}`,
    "script-src-attr 'none'",
    "worker-src 'self' blob:", // the text editor's search and Office start workers from a blob
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-src 'self'",
  ].join("; ");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = readFileSync(PAGE, "utf8");
  const have = META.exec(html)?.[1], want = pagePolicy(html);
  if (have === want) process.stdout.write("check-page-policy: OK\n");
  else if (process.argv.includes("--write") && have !== undefined) {
    writeFileSync(PAGE, html.replace(META, () => `<meta http-equiv="Content-Security-Policy" content="${want}">`));
    process.stdout.write("check-page-policy: written\n");
  } else {
    process.stderr.write(`check-page-policy: the policy in ${path.relative(process.cwd(), PAGE)} is ${have === undefined ? "missing" : "out of date"}; run node scripts/check-page-policy.mjs --write\n`);
    process.exit(1);
  }
}
