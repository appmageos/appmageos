// App Center's programs and files belong to the home the account database names. The lookup used a function that was
// never imported; the error was swallowed, so the server's own HOME and USER were used every time.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AppCenterService from "../src/server/services/AppCenterService.js";

const NAMES = ["PATH", "HOME", "USER", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

/** A started service, with a `getent` that runs SCRIPT and a server whose own HOME is another folder. */
async function started(t, script) {
  const base = await mkdtemp(path.join(os.tmpdir(), "center-env-"));
  const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
  t.after(async () => {
    for (const name of NAMES) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    await rm(base, { recursive: true, force: true });
  });
  for (const folder of ["bin", "account", "server"]) await mkdir(path.join(base, folder));
  await writeFile(path.join(base, "bin/getent"), `#!/bin/sh\n${script.replaceAll("BASE", base)}\n`);
  await chmod(path.join(base, "bin/getent"), 0o755);
  for (const name of NAMES) delete process.env[name];
  Object.assign(process.env, { PATH: `${base}/bin:${before.PATH}`, HOME: `${base}/server`, USER: "server" });
  const service = new AppCenterService({ getService: async () => ({ getPortalUrl: async () => "https://portal.example" }) });
  const warnings = [];
  Object.defineProperty(service, "log", { value: { info() {}, debug() {}, error() {}, warn: (...entry) => warnings.push(entry) } });
  Object.defineProperty(service, "providers", { value: { select: () => [] } });
  await service.initialize();
  return { service, warnings, base };
}

test("the account database says whose home the App Center uses", async t => {
  const { service, warnings, base } = await started(t, '[ "$1" = passwd ] && [ "$2" = "$(id -u)" ] && echo "person:x:$2:$2::BASE/account:/bin/sh"');
  assert.deepEqual([service.userEnv.USER, service.userEnv.LOGNAME, service.userEnv.HOME], ["person", "person", `${base}/account`]);
  assert.equal(service.userEnv.XDG_DATA_HOME, `${base}/account/.local/share`);
  assert.equal(service.statePath, `${base}/account/.local/share/appmage/app-center/state.json`);
  assert.ok((await stat(`${base}/account/.cache/appmage/app-center`)).isDirectory());
  assert.deepEqual(warnings, []);
});

test("without an answer the server's own home is used, and the log says so", async t => {
  const { service, warnings, base } = await started(t, "exit 2");
  assert.deepEqual([service.userEnv.USER, service.userEnv.HOME], ["server", `${base}/server`]);
  assert.equal(warnings.length, 1);
});
