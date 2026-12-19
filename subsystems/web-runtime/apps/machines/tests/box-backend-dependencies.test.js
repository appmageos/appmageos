import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { APPLICATION_BACKENDS } from "../../system-ui-server/src/server/application-backends.generated.js";

test("the deployed Machines facade declares every service requested by its backend", async () => {
  const app = APPLICATION_BACKENDS.find(item => item.id === "org.appmage.Machines");
  const local = app.backendModules.services.map(service => service.name);
  const allowed = new Set([...local, ...app.backend.sharedServices]);
  const root = new URL("../src/server/", import.meta.url);
  const files = await readdir(root, { recursive: true });
  const used = new Set();
  for (const file of files.filter(file => file.endsWith(".js"))) {
    const source = await readFile(new URL(file, root), "utf8");
    for (const [, name] of source.matchAll(/\.getService\(["']([^"']+)["']\)/gu)) {
      assert.ok(allowed.has(name), file + " requests undeclared service " + name);
      used.add(name);
    }
  }
  assert.ok(used.has("AppCenterService") && used.has("PtySessionService"));
});
