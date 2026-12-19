import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { APPLICATION_PACKAGES } from "../../system-ui-server/src/client/core/application-packages.generated.js";
import { AvatarModelRegistry } from "../src/client/components/avatar/models/AvatarModelRegistry.js";

test("Shell package owns its real entrypoints/contributions without a launcher app or legacy prototype aliases", async () => {
  const descriptor = APPLICATION_PACKAGES.find(app => app.id === "org.appmage.DesktopShell");
  assert.equal(descriptor.kind, "shell"); assert.equal(descriptor.registry, null);
  assert.deepEqual(descriptor.entrypoints.map(entry => entry.route), ["/desktop", "/lock", "/login"]);
  for (const source of [...descriptor.entrypoints.map(entry => entry.componentSource), ...descriptor.contributions.map(entry => entry.entry.componentSource)])
    assert.ok(source.startsWith("subsystems/web-runtime/apps/desktop-shell/src/client/components/"));
  for (const name of ["Taskbar", "AppTaskbar", "AppLauncher", "QuickSettings", "WorkspaceSwitcher", "LockScreen", "TextEditorApp"])
    await assert.rejects(access(new URL(`../../system-ui-server/src/client/components/${name}.js`, import.meta.url)), { code: "ENOENT" });
  const root = await readFile(new URL("../src/client/components/desktop/OsDesktopRoot.js", import.meta.url), "utf8");
  assert.doesNotMatch(root, /TextEditorApp:\s*"TextEditorApp"/);
});

test("Bundled default models use existing private package assets rather than old global URLs", async () => {
  // Check the registry the avatar actually uses, not only a bare one; the controller
  // used to add a "sample-a" built-in whose VRM was never shipped.
  const { AgentAvatarController } = await import("../src/client/components/avatar/core/AgentAvatarController.js");
  const registry = new AgentAvatarController({ canvas: null }).modelRegistry;
  assert.deepEqual(registry.listBuiltIn().map(model => model.id), ["appmage-spark-v2", "appmage-halo"]);
  assert.equal(registry.get("sample-a"), null);
  assert.equal(registry.getDefault().id, "appmage-spark-v2");
  for (const model of registry.listBuiltIn()) {
    const resource = new URL(model.resource);
    assert.ok(resource.href.startsWith(new URL("../assets/avatar/models/", import.meta.url).href));
    assert.ok((await readFile(resource)).byteLength > 100 * 1024);
  }
});
