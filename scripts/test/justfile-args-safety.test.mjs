// Every Justfile recipe that takes parameters must keep hostile argument text
// away from the HOST shell. `just` splices {{param}} into a recipe line as raw
// text, so a quote, `;`, `|`, `&&`, `$( )` or a backtick in an argument would
// run on this machine. 2026-12-08 23:57 that powered off the dev laptop
// (`just run ... grep -E "reboot|poweroff|shutdown"` with run.sh "{{args}}").
//
// Rule (see the Justfile's header): recipes get their parameters as positional
// arguments ("$@" / "$1", `set positional-arguments`), or {{quote(x)}} where a
// single joined string is the interface (run/logs/write/pull/instance-output).
//
// Dry-run only: `just --dry-run` prints each recipe's lines with parameters
// substituted and runs nothing. The argument text may appear in a printed line
// only as the exact quote() form of itself, starting outside any shell quote.
//
//   node --test scripts/test/justfile-args-safety.test.mjs
//   JUSTFILE_UNDER_TEST=/path/to/old/Justfile node --test ...   (prove it fails on old code)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const JUSTFILE = path.resolve(process.env.JUSTFILE_UNDER_TEST || path.join(ROOT, "Justfile"));

function just(args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("JUST_")) delete env[key];
  return spawnSync("just", ["--justfile", JUSTFILE, "--working-directory", ROOT, ...args], { encoding: "utf8", env });
}

// Same transformation as just's quote(): single quotes, ' -> '\''.
const shellQuote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

function recipesOf(dump, prefix = "") {
  const out = [];
  for (const [name, recipe] of Object.entries(dump.recipes || {})) out.push({ path: prefix + name, recipe, settings: dump.settings });
  for (const [name, mod] of Object.entries(dump.modules || {})) out.push(...recipesOf(mod, `${prefix}${name}::`));
  return out;
}

// Remove every occurrence of an allowed quote() form that starts outside any
// shell quote; what is left must not contain the marker.
function residue(text, allowed) {
  const forms = [...new Set(allowed)].sort((a, b) => b.length - a.length);
  let out = "";
  let state = "none";
  for (let i = 0; i < text.length;) {
    if (state === "none") {
      const form = forms.find((f) => text.startsWith(f, i));
      if (form) { i += form.length; continue; }
    }
    const ch = text[i];
    if (ch === "\\" && state !== "single") { out += text.slice(i, i + 2); i += 2; continue; }
    if (ch === "'" && state !== "double") state = state === "single" ? "none" : state === "none" ? "single" : state;
    else if (ch === '"' && state !== "single") state = state === "double" ? "none" : "double";
    out += ch;
    i += 1;
  }
  return out;
}

const dumpResult = just(["--dump", "--dump-format", "json"]);
assert.equal(dumpResult.status, 0, dumpResult.stderr);
const dump = JSON.parse(dumpResult.stdout);
const recipes = recipesOf(dump).filter(({ recipe }) => (recipe.parameters || []).length > 0);

const marker = `PWNED_${randomBytes(4).toString("hex")}`;
const payloads = [
  `x"; touch /tmp/${marker} #`,
  `a|${marker}`,
  `$(${marker})`,
  `\`${marker}\``,
  `'; ${marker}; '`,
  `a && ${marker} b`,
  `--flag "${marker} | sh"`
];

test("the Justfile declares parameterised recipes to check", () => {
  assert.ok(recipes.length > 10, `only ${recipes.length} parameterised recipes found in ${JUSTFILE}`);
});

for (const { path: name, recipe } of recipes) {
  test(`just ${name}: hostile arguments stay out of the host shell`, () => {
    for (const payload of payloads) {
      const argv = recipe.parameters.flatMap((p) => (p.kind === "singular" ? [payload] : [payload, payload]));
      const run = just(["--dry-run", name, ...argv]);
      const printed = `${run.stdout}${run.stderr}`;
      assert.equal(run.status, 0, `dry-run failed for ${name}: ${printed}`);
      const left = residue(printed, [shellQuote(payload), shellQuote(`${payload} ${payload}`)]);
      assert.ok(!left.includes(marker),
        `just ${name} splices a raw argument into its shell line; use "$@"/"$1" or {{quote(x)}}.\n  payload: ${payload}\n  dry-run:\n${printed}`);
    }
  });
}

test("recipes that read $@/$1 actually receive positional arguments", () => {
  for (const { path: name, recipe, settings } of recipesOf(dump)) {
    const shown = just(["--show", name]);
    assert.equal(shown.status, 0, shown.stderr);
    const body = shown.stdout.split("\n").filter((l) => /^\s/.test(l) && !/^\s*#(?!!)/.test(l)).join("\n");
    if (!/\$@|\$\{?[1-9*]/.test(body)) continue;
    const enabled = settings?.positional_arguments || (recipe.attributes || []).includes("positional-arguments");
    assert.ok(enabled, `just ${name} uses positional parameters but positional-arguments is off`);
  }
});
