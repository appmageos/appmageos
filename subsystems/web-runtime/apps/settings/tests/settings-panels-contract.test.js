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
    // A page either saves through the shell (SettingsChangeSaver calls save) or says that it saves each change itself.
    // With neither, a changed control would keep nothing and say nothing.
    assert.ok(typeof instance.save === "function" || PanelClass.immediate === true, `${file} must implement save(shell) or declare static immediate = true`);
  }
});

// The shell binds a page after it drew it. A page whose render() bound them too did everything a person pressed twice:
// two recorder windows for one shortcut, a password changed twice, a startup app removed and then "not found".
test("a page's render() only draws: its controls are bound once, by the shell or its own redraw()", async () => {
  for (const file of fs.readdirSync(settingsDir).filter((name) => name.endsWith("Panel.js"))) {
    const source = fs.readFileSync(path.join(settingsDir, file), "utf8");
    const render = /\n  async render\([\s\S]*?\n  \}\n/u.exec(source)?.[0] || "";
    assert.doesNotMatch(render, /this\.bindEvents\(/u, `${file}: render() binds its controls; the shell binds them again`);
  }
});

// Only a PersonError's words reach the status line (OperationError.js): a sentence thrown as a plain Error is just logged.
// These four show the text of such an error in their own dialog.
const OWN_DIALOGS = new Set(["BackupPanel.js", "CloudDrivesPanel.js", "OnlineAccountsPanel.js", "SyncPanel.js"]);

test("a page's own sentence about a failure is a PersonError, so the person reads it", () => {
  for (const file of fs.readdirSync(settingsDir, { recursive: true }).filter((name) => name.endsWith(".js") && !OWN_DIALOGS.has(name)))
    assert.doesNotMatch(fs.readFileSync(path.join(settingsDir, file), "utf8"), /new Error\((?:\w+\.)*t\(/u, `${file}: throw new PersonError(...)`);
});
