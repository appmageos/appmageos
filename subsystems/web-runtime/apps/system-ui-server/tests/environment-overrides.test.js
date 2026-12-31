// The person's own variables: adding a folder to PATH never takes the computer's own folders away, nothing is left out in
// silence, and a file that can't be read is not "no variables".
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readEnvironmentOverrides, writeEnvironmentOverrides } from "../src/server/helpers/environment-overrides.js";
import SystemBusSettingsService from "../src/server/services/SystemBusSettingsService.js";

// The file is given: never the home folder of whoever runs this test.
async function home(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "environment-")), file = path.join(dir, ".config/environment.d/90-appmage.conf");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { file, load: () => readEnvironmentOverrides(file), save: (values) => writeEnvironmentOverrides(file, values) };
}

test("a folder of one's own is searched before the computer's, which stay", async (t) => {
  const { load, save, file } = await home(t);
  assert.deepEqual(await load(), {});
  const saved = await save({ EDITOR: "vi", PATH: "~/bin:/opt/tools" });
  assert.deepEqual(saved, { EDITOR: "vi", PATH: "$HOME/bin:/opt/tools" });
  assert.equal(await readFile(file, "utf8"), "EDITOR=vi\nPATH=$HOME/bin:/opt/tools:$PATH\n");
  assert.deepEqual(await save(saved), saved, "saved again it stays the same");
  await save({});
  assert.deepEqual(await load(), {});
});

test("what can't be kept is refused by name, and the file stays", async (t) => {
  const { load, save, file } = await home(t);
  await save({ EDITOR: "vi" });
  for (const [values, code, names] of [[{ "MY-VAR": "1", OK: "1" }, "INVALID_VARIABLE_NAME", ["MY-VAR"]], [{ A: "one\nPATH=/x" }, "INVALID_VARIABLE_VALUE"], [{ PATH: "bin" }, "INVALID_PATH_FOLDER", ["bin"]]]) {
    await assert.rejects(save(values), (error) => { assert.equal(error.code, code); assert.deepEqual(error.details?.names, names); return true; });
    assert.equal(await readFile(file, "utf8"), "EDITOR=vi\n");
  }
});

test("a file that can't be read is not shown as empty", async (t) => {
  const { load, save, file } = await home(t);
  await mkdir(file, { recursive: true });
  await assert.rejects(load());
});

test("the computer's name is changed only when it is read back", async () => {
  const service = Object.create(SystemBusSettingsService.prototype);
  let name = "old", takes = true, refusal = null;
  service.interface = async (_bus, _path, iface) => (iface.endsWith("Properties") ? { Get: async () => ({ value: name }) }
    : { SetStaticHostname: async (wanted) => { if (refusal) throw refusal; if (takes) name = wanted; } });
  assert.deepEqual(await service.setHostname("new"), { success: true, hostname: "new" });
  takes = false;
  await assert.rejects(service.setHostname("other"), { code: "HOSTNAME_NOT_CHANGED" });
  refusal = Object.assign(new Error("no"), { type: "org.freedesktop.DBus.Error.InteractiveAuthorizationRequired" });
  await assert.rejects(service.setHostname("other"), { code: "ADMIN_REQUIRED" });
});
