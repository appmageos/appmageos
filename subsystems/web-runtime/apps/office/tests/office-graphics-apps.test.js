import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = relative => fs.readFileSync(path.join(appRoot, relative), "utf8");

test("the unified Office application owns document, spreadsheet, and presentation formats", () => {
  const office = read("src/client/components/OsOfficeApp.js");
  const layout = read("src/client/office-layout.js");
  assert.match(office, /export class OsOfficeApp/);
  assert.match(office, /SUPPORTED_OFFICE_EXTS/);
  assert.match(office, /WriterEngineAdapter/);
  assert.match(office, /newUntitledTab/);
  assert.match(layout, /type: "OsOfficeApp"/);
});

test("graphics applications registered by the shell have corresponding components", () => {
  for (const [id, component, filename] of [
    ["org.appmage.Draw", "OsDrawApp", "OsDrawApp.js"],
    ["org.appmage.Photos", "OsPhotosApp", "OsPhotosApp.js"]
  ]) {
    const matches = BUILTIN_APPS.filter(app => app.id === id);
    assert.equal(matches.length, 1, `one authoritative entry for ${id}`);
    assert.equal(matches[0].component, component);
    const source = matches[0].componentSource
      ? fs.readFileSync(path.resolve(appRoot, "../../../..", matches[0].componentSource), "utf8")
      : read(`src/client/components/${filename}`);
    assert.match(source, new RegExp(`export class ${component}`));
  }
});

test("retired split office components cannot silently return to the registry", () => {
  const registry = fs.readFileSync(new URL("../../system-ui-server/src/server/services/DesktopAppRegistryService.js", import.meta.url), "utf8");
  assert.doesNotMatch(registry, /OsWriterApp|OsCalcApp|OsImpressApp/);
});

test("the shared app shell does not inject obsolete office transfer controls", () => {
  const shell = fs.readFileSync(new URL("../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js", import.meta.url), "utf8");
  assert.match(shell, /quickActionsEnabled:\s*false/);
  assert.match(shell, /readDocumentFile\(filePath, encoding/);
});
