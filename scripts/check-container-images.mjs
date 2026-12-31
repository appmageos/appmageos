#!/usr/bin/env node
// A container image is named with its registry: `docker.io/library/nats:2`, not `nats:2`. Docker adds docker.io by itself;
// Podman, which AppMageOS has, doesn't guess and stops. Checked: every FROM of a Dockerfile, and in shell scripts
// the image variables (`…IMAGE=`) and defaults (`${…IMAGE:-…}`) with a tag or digest, and those written into a run command.
// An image made here needs no registry: LOCAL.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Images our own scripts build and tag. */
const LOCAL = /^(?:localhost\/|appmage-|webkit-builder\b|scratch$)/u;

const NAME = String.raw`[a-z0-9][a-z0-9._/-]*(?:@sha256:[0-9a-f]{64}|:[A-Za-z0-9][A-Za-z0-9._-]*)`;
/** The first part of a name with a registry has a dot or a port, or is localhost. */
export const named = (image) => LOCAL.test(image) || /^(?:localhost|[^/]*[.:][^/]*)\//u.test(image);

export function check(file, text) {
  const wrong = [];
  const add = (index, image) => { if (!named(image)) wrong.push(`${file}:${text.slice(0, index).split("\n").length}: ${image} has no registry (docker.io/library/${image})`); };
  if (/(?:^|\/)(?:Docker|Container)file[^/]*$/u.test(file)) {
    const stages = new Set();
    for (const m of text.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gimu)) {
      if (!stages.has(m[1]) && !m[1].startsWith("$")) add(m.index, m[1]);
      if (m[2]) stages.add(m[2]);
    }
  } else if (file.endsWith(".sh")) {
    for (const m of text.matchAll(new RegExp(String.raw`IMAGE(?:=|:-)["']?(${NAME})`, "gu"))) add(m.index, m[1]);
    const joined = text.replace(/\\\n/gu, "  "); // same length: the places stay
    for (const m of joined.matchAll(/^(?!\s*#).*\b(?:docker|podman) (?:run|create|pull)\b(.*)$/gmu)) {
      for (const word of m[1].split(/\s+/u)) if (new RegExp(`^${NAME}$`, "u").test(word) && !/^[0-9.]+:/u.test(word)) add(m.index, word);
    }
  }
  return wrong;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0")
    .filter((file) => /(?:^|\/)(?:Docker|Container)file[^/]*$|\.sh$/u.test(file));
  const recipes = files.filter((file) => !file.endsWith(".sh"));
  const wrong = files.flatMap((file) => check(file, readFileSync(path.join(ROOT, file), "utf8")));
  if (recipes.length < 5) wrong.push(`only ${recipes.length} container recipes found: the check looks in the wrong place`);
  if (wrong.length) { process.stderr.write(`check-container-images: ${wrong.length} problem(s)\n${wrong.join("\n")}\n`); process.exit(1); }
  process.stdout.write(`check-container-images: ${files.length} files, every image names its registry\n`);
}
