import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const settingsDir = path.join(appRoot, "src", "client", "components", "panels");

test("all settings panels conform to the modern standalone panel contract", async () => {
  const panelFiles = fs.readdirSync(settingsDir)
    .filter(f => f.endsWith("Panel.js"))
    .sort();

  assert.ok(panelFiles.length >= 28, `Expected at least 28 settings panels, found ${panelFiles.length}`);

  for (const file of panelFiles) {
    const fullPath = path.join(settingsDir, file);
    const source = fs.readFileSync(fullPath, "utf8");

    // Static source contracts
    assert.doesNotMatch(source, /mockRoot/, `${file} must not contain legacy mockRoot`);
    assert.doesNotMatch(source, /renderTabContent/, `${file} must not delegate to legacy renderTabContent`);
    assert.doesNotMatch(source, /OsSettingsShellOriginal/, `${file} must not reference OsSettingsShellOriginal`);

    // Dynamic import contract
    const module = await import(fullPath);
    const PanelClass = module.default;

    assert.ok(PanelClass, `${file} must export a default class`);
    assert.strictEqual(typeof PanelClass, "function", `${file} default export must be a constructor function`);

    assert.strictEqual(typeof PanelClass.id, "string", `${file} must declare static id`);
    assert.ok(PanelClass.id.length > 0, `${file} static id must not be empty`);

    assert.strictEqual(typeof PanelClass.label, "string", `${file} must declare static label`);
    assert.ok(PanelClass.label.length > 0, `${file} static label must not be empty`);

    assert.strictEqual(typeof PanelClass.icon, "string", `${file} must declare static icon`);
    assert.ok(PanelClass.icon.length > 0, `${file} static icon must not be empty`);

    assert.strictEqual(typeof PanelClass.position, "number", `${file} must declare static position as a number`);

    const instance = new PanelClass();
    assert.strictEqual(typeof instance.render, "function", `${file} instance must implement render(shell, container)`);
    assert.strictEqual(typeof instance.save, "function", `${file} instance must implement save(shell)`);
  }
});
