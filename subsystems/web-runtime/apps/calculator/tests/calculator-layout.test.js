import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const componentUrl = new URL("../src/client/components/OsCalculatorApp.js", import.meta.url);
const registryUrl = new URL("../../system-ui-server/src/server/services/DesktopAppRegistryService.js", import.meta.url);
const manifestUrl = new URL("../app.json", import.meta.url);

test("Calculator keeps compact proportions without losing responsive panels", async () => {
  const [component, registry] = await Promise.all([
    readFile(componentUrl, "utf8"),
    readFile(registryUrl, "utf8")
  ]);
  // The layout itself is checked in a real browser (calculator-responsive.test.js).
  assert.match(component, /container: osa-calc \/ size/);
  assert.match(component, /tabsEnabled: false/);
  assert.match(component, /--ab-focus-ring/);
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  assert.equal(manifest.id, "org.appmage.Calculator");
  assert.equal(manifest.launch.policy, "singleton");
  assert.equal(manifest.launch.width, 360); // Opens at the standard mode's compact size
  assert.equal(manifest.launch.height, 580);
  assert.match(registry, /width: app\.width,[\s\S]*height: app\.height/);
});
