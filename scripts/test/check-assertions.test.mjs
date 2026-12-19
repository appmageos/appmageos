import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

const exec = promisify(execFile), root = fileURLToPath(new URL("../../", import.meta.url));
const helper = path.join(root, "scripts/lib/check-assertions.sh");
const invoke = args => exec("bash", ["-c", 'set -euo pipefail; source "$1"; shift; reject_grep_match "$@"; printf reached-after-check', "fixture", helper, ...args]);

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-check-assertion-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "input.txt");
  await writeFile(file, "approved-value\n");
  return { directory, file };
}

test("absence passes without changing caller errexit behavior", async t => {
  const { file } = await fixture(t);
  assert.equal((await invoke(["-Fq", "missing-value", file])).stdout, "reached-after-check");
});
test("a forbidden match stops the caller before following statements", async t => {
  const { file } = await fixture(t);
  await assert.rejects(invoke(["-Fq", "approved-value", file]), error => error.code === 1 && error.stdout === "" && /unexpected match/u.test(error.stderr));
});
test("a missing input is an error, not successful absence", async t => {
  const { directory } = await fixture(t);
  await assert.rejects(invoke(["-Fq", "x", path.join(directory, "missing")]), error => error.code === 2 && error.stdout === "");
});
test("invalid regex is an error, not successful absence", async t => {
  const { file } = await fixture(t);
  await assert.rejects(invoke(["-Eq", "[", file]), error => error.code === 2 && error.stdout === "");
});
test("recursive caller checks retain positive and negative meaning", async t => {
  const { directory } = await fixture(t);
  await mkdir(path.join(directory, "nested"));
  await writeFile(path.join(directory, "nested/input.txt"), "retired-capture-backend\n");
  await assert.rejects(invoke(["-Rqs", "retired-capture-backend", directory]), error => error.code === 1);
  assert.equal((await invoke(["-Rqs", "not-present", directory])).stdout, "reached-after-check");
});
test("literal patterns are argv data, not evaluated shell code", async t => {
  const { file } = await fixture(t);
  const pattern = '$(printf should-not-execute) "quoted"';
  await writeFile(file, `${pattern}\n`);
  await assert.rejects(invoke(["-Fq", "--", pattern, file]), error => error.code === 1 && error.stdout === "");
});
test("existing build guards share the assertion and do not reintroduce unguarded inverted grep", async () => {
  for (const name of ["check-package-profiles.sh", "check-boot-branding.sh", "check-remote-session-build.sh", "check-subsystems.sh", "check-portable-write-policy.sh"]) {
    const source = await readFile(path.join(root, "scripts", name), "utf8");
    assert.ok(source.includes('source "$ROOT_DIR/scripts/lib/check-assertions.sh"'), name);
    assert.doesNotMatch(source, /^\s*!\s+grep\b/mu, name);
  }
});

for (const marker of ["portable", "installed", null]) {
  test(`factory account guard: ${marker ?? "live without marker"}`, async t => {
    const { directory } = await fixture(t);
    const source = await readFile(path.join(root, "mkosi.extra/usr/lib/appmage/ensure-default-homed-user"), "utf8");
    const guard = source.match(/^if \[\[ -f \/var\/lib\/appmage\/provisioning\/portable\.json \|\| -f \/var\/lib\/appmage\/provisioning\/installed\.json \]\]; then\n([\s\S]*?)^fi$/mu);
    assert.ok(guard, "persistent-mode guard exists");
    // Execute only this exact, bounded early exit, never the account script.
    assert.equal(guard[1], "  loginctl disable-linger appmage 2>/dev/null || true\n  rm -f /var/lib/systemd/linger/appmage\n  exit 0\n");
    for (const operation of ["if ! getent passwd appmage", "appmage-userctl create", "| chpasswd"]) {
      assert.ok(source.indexOf(operation) > guard.index + guard[0].length, operation);
    }
    const provisioning = path.join(directory, "var/lib/appmage/provisioning");
    const linger = path.join(directory, "var/lib/systemd/linger/appmage");
    await mkdir(provisioning, { recursive: true });
    await mkdir(path.dirname(linger), { recursive: true });
    await writeFile(linger, "owned synthetic fixture\n");
    if (marker) await writeFile(path.join(provisioning, `${marker}.json`), "{}\n");
    const bounded = guard[0].replaceAll("/var/lib/", '"$fixtureRoot"/var/lib/');
    const script = `set -euo pipefail\nfixtureRoot="$1"\nloginctl() { [[ "$*" == "disable-linger appmage" ]]; }\n${bounded}\nexit 99\n`;
    if (marker) {
      await exec("bash", ["-c", script, "fixture", directory]);
      await assert.rejects(readFile(linger), { code: "ENOENT" });
    } else {
      await assert.rejects(exec("bash", ["-c", script, "fixture", directory]), { code: 99 });
      assert.equal(await readFile(linger, "utf8"), "owned synthetic fixture\n");
    }
  });
}
