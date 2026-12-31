// One list of source checks for the build, `just sync` and test-all.sh. There were three lists, and they differed: a tree
// that passed one of them did not build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPTS = path.resolve(import.meta.dirname, "..");
const RULES = path.join(SCRIPTS, "check-source-rules.sh");
const listed = execFileSync("bash", [RULES, "--list"], { encoding: "utf8" }).trim().split("\n");

// Checks that are not about the source tree alone, each with the place that runs it.
const ELSEWHERE = {
  "check-agent-app-coverage.mjs": "build-os.sh, for a release", "check-boot-branding.sh": "build-os.sh, reads built files", "check-build-provenance.sh": "build-os.sh, with the build tree",
  "check-custom-package-allowlist.py": "build-os.sh, reads the built packages", "check-custom-packages.sh": "build-os.sh and sync-all.sh, reads the built packages",
  "check-image-packages.py": "build-os.sh, reads the image", "check-image-size-budget.sh": "build-os.sh, reads the image", "check-portable-write-policy.sh": "build-os.sh, reads built files",
  "check-remote-session-build.sh": "build-os.sh, reads built files", "check-staged-image-tree.py": "build-os.sh, reads the build tree", "check-mkosi-extra-libs.py": "build-os.sh and sync-all.sh, their first step",
  "check-docs.mjs": "test-all.sh, also reads files outside the image", "check-package-advisories.py": "by hand before a release, asks the network", "check-library-advisories.py": "by hand before a release, asks the network",
  "check-published.py": "the publish scripts, reads the public addresses", "check-model-sources.mjs": "its own CI job, asks the network",
  "check-download-ranges.py": "by hand, asks a server", "check-update-channel.sh": "its own CI job, asks a server", "check-boot-budget.sh": "by hand, on an instance", "check-os.sh": "by hand, on an instance",
  "check-erofs-determinism.sh": "by hand, builds an image twice", "check-package-profiles.sh": "by hand, resolves the packages of both profiles", "check-subsystems.sh": "its own CI job",
  "check-agent-rpc-usage.mjs": "by hand, a report", "check-voice-clips.mjs": "by hand, listens to the recorded clips", "check-source-rules.sh": "the list itself",
};

test("every check of the repository is in the one list, or named here with the place that runs it", () => {
  const names = readdirSync(SCRIPTS).filter((name) => /^check-.*\.(mjs|py|sh)$/u.test(name));
  assert.deepEqual(names.filter((name) => !listed.includes(name) && !Object.hasOwn(ELSEWHERE, name)), []);
  assert.deepEqual([...listed, ...Object.keys(ELSEWHERE)].filter((name) => !readdirSync(SCRIPTS).includes(name)), [], "no entry without its file");
  assert.equal(new Set(listed).size, listed.length);
  for (const [name, place] of Object.entries(ELSEWHERE)) {
    for (const script of place.match(/\b(?:build-os|sync-all|test-all)\.sh\b/gu) || []) assert.ok(readFileSync(path.join(SCRIPTS, script), "utf8").includes(name), `${script} runs ${name}`);
  }
});

test("the texts of the five languages are checked with the list", () => {
  for (const name of ["i18n-tool.js", "generate-initrd-unlock-strings.py"]) assert.ok(listed.includes(name), name);
});

test("the build, the sync and test-all run the list, and none of them has a second one", () => {
  for (const name of ["build-os.sh", "sync-all.sh", "test-all.sh"]) {
    const lines = readFileSync(path.join(SCRIPTS, name), "utf8").split("\n").filter((line) => !line.trim().startsWith("#"));
    assert.ok(lines.some((line) => /^\s*scripts\/check-source-rules\.sh\b/u.test(line)), `${name} runs the list`);
    assert.deepEqual(lines.filter((line) => !line.includes("--test") && listed.some((rule) => rule.startsWith("check-") && line.includes(`scripts/${rule}`))), [], name);
  }
  // `just` may run single checks; a recipe with several of them is a second list. (`just check-i18n` also compares generated texts.)
  for (const recipe of readFileSync(path.join(SCRIPTS, "../Justfile"), "utf8").split("\n\n"))
    assert.ok(listed.filter((rule) => rule.startsWith("check-") && recipe.includes(`scripts/${rule}`)).length < 3, recipe);
});

test("a failed check does not hide the next one, and the run fails and names it", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "source-rules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "scripts"));
  copyFileSync(RULES, path.join(root, "scripts/check-source-rules.sh"));
  chmodSync(path.join(root, "scripts/check-source-rules.sh"), 0o755);
  const write = (broken) => { for (const name of listed) writeFileSync(path.join(root, "scripts", name), name.endsWith(".py") ? `print("ran ${name}")\n` : `console.log("ran ${name}", ...process.argv.slice(2)); process.exit(${name === broken ? 1 : 0});\n`); };
  const run = () => spawnSync(path.join(root, "scripts/check-source-rules.sh"), { encoding: "utf8" });
  write(null);
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /generate-agent-catalogue\.mjs --check\n/u, "it compares and never writes");
  write(listed[0]);
  const bad = run();
  assert.equal(bad.status, 1);
  assert.ok(bad.stderr.includes(`1 of ${listed.length} failed: ${listed[0]}`), bad.stderr);
  for (const name of listed) assert.ok(bad.stdout.includes(`ran ${name}`), `${name} still ran`);
});
