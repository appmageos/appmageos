import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
const exec = promisify(execFile);

test("Machines retired deployment flags refuse before transport", async () => {
  const source = await readFile("scripts/sync-all.sh", "utf8");
  const parse = source.slice(source.indexOf("SKIP_COMPILE=0"), source.indexOf("# Resolve target instance"));
  for (const flag of ["--machines-only", "--machines-native"]) {
    await assert.rejects(exec("bash", ["-c", `${parse}\nprintf 'TRANSPORT_REACHED\\n'`, "scope", flag]), error => {
      assert.equal(error.code, 2); assert.match(error.stderr, /Machines is packaged/u); assert.ok(!error.stdout.includes("TRANSPORT_REACHED")); return true;
    });
  }
});

test("shared command execution, Machines SDK and streaming retain one canonical Incus implementation", async () => {
  const command = await readFile("subsystems/web-runtime/apps/system-ui-server/src/server/services/CommandExecutionService.js", "utf8");
  const sdk = await readFile("subsystems/web-runtime/packages/app-sdk/src/server/compute.js", "utf8");
  const source = await readFile("scripts/sync-all.sh", "utf8");
  assert.match(command, /\.\/machines\/providers\/IncusProvider\.js/u);
  assert.match(sdk, /apps\/system-ui-server\/src\/server\/services\/machines\/providers\/IncusProvider\.js/u);
  assert.doesNotMatch(sdk, /apps\/machines\//u);
  assert.match(source, /system-ui-server\/src\/server\/services\/machines\/providers\/IncusProvider\.js/u);
  const module = await import("../../subsystems/web-runtime/apps/system-ui-server/src/server/services/CommandExecutionService.js");
  assert.equal(typeof module.default, "function", "Shared entrypoint must import without app-private sources");
});
import { withAppTestEnvironment } from "../lib/app-test-environment.mjs";
import { stat } from "node:fs/promises";
import { validateAgentSourceMap } from "../lib/check-agent-source-map.mjs";

test("Agent source maps reject stale empty directory trees rather than passing a removed app source", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const root = await mkdtemp("/tmp/appmage-guide-map-");
  const manifest = {sourceRoots:[{id:"code",repositoryPath:"src"}],topics:[{id:"app",sources:[{root:"code",path:"old-app",symbols:[]}]}]};
  try {
    await mkdir(`${root}/src/old-app/empty-child`, {recursive:true});
    assert.ok((await validateAgentSourceMap(manifest, root)).some(error=>error.includes("directory contains no source files")));
    await writeFile(`${root}/src/old-app/example.js`, "export const present = true;\n");
    assert.deepEqual(await validateAgentSourceMap(manifest, root), []);
  } finally { await rm(root, {recursive:true,force:true}); }
});

test("Shared gate names explicit tests and delegates moved Media/Shell suites to their owners", async () => {
  const { readFile } = await import("node:fs/promises");
  const justfile = await readFile("Justfile", "utf8");
  const recipe = justfile.slice(justfile.indexOf("test-app-contracts:\n"), justfile.indexOf("\ntest-media-live "));
  assert.doesNotMatch(recipe, /&& bun test\s*$/mu);
  assert.match(recipe, /just test-app org\.appmage\.Media/);
  assert.match(recipe, /just test-app org\.appmage\.DesktopShell/);
  const all = await readFile("scripts/test-app-packages.mjs", "utf8");
  assert.doesNotMatch(all, /filter\(app\s*=>\s*app\.kind\s*===\s*["']app["']/u);
});

test("Package host tests receive isolated XDG roots and clean up after success or failure", async () => {
  const inherited = { XDG_CONFIG_HOME: "/real/config", HOME: "/real/home", TOKEN: "not-emitted" };
  let first, second;
  const value = await withAppTestEnvironment(async env => {
    first = env;
    assert.equal(env.HOME, inherited.HOME); assert.equal(env.APPMAGE_TEST_ENV, "1");
    assert.notEqual(env.XDG_CONFIG_HOME, inherited.XDG_CONFIG_HOME);
    for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]) assert.ok((await stat(env[key])).isDirectory());
    return 42;
  }, inherited);
  assert.equal(value, 42);
  await assert.rejects(stat(first.XDG_CONFIG_HOME), { code: "ENOENT" });
  await assert.rejects(withAppTestEnvironment(async env => { second = env; throw new Error("owned failure"); }, inherited), /owned failure/);
  assert.notEqual(second.XDG_CONFIG_HOME, first.XDG_CONFIG_HOME);
  await assert.rejects(stat(second.XDG_CONFIG_HOME), { code: "ENOENT" });
  assert.deepEqual(inherited, { XDG_CONFIG_HOME: "/real/config", HOME: "/real/home", TOKEN: "not-emitted" });
});
