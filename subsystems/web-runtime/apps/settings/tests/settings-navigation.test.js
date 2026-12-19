import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const settingsDir = path.join(appRoot, "src", "client", "components", "panels");
const shellPath = path.join(appRoot, "src", "client", "components", "OsSettingsShell.js");

test("settings panels remain discoverable and have a dynamic fallback section", () => {
  const files = fs.readdirSync(settingsDir).filter(file => file.endsWith("Panel.js")).sort();
  assert.ok(files.length > 0, "settings panel directory should contain panel modules");

  for (const file of files) {
    const source = fs.readFileSync(path.join(settingsDir, file), "utf8");
    assert.match(source, /static\s+id\s*=\s*["'][^"']+["']/, `${file} must declare static id`);
    assert.match(source, /static\s+label\s*=\s*["'][^"']+["']/, `${file} must declare static label`);
  }

  const shellSource = fs.readFileSync(shellPath, "utf8");
  assert.match(shellSource, /const\s+SETTINGS_NAV_SECTIONS\s*=/, "settings navigation must be centralized");
  assert.match(shellSource, /id:\s*"other"/, "unclassified panels must render in the Other section");
  assert.match(shellSource, /renderSidebarSections\(\)/, "sidebar must be rendered from the centralized section model");
});

// Review 2026-12-06: System is always the last group, About always its last item,
// even when an uncategorized panel or a panel with a later position exists.
test("System is the last sidebar group and About its last item", async () => {
  await import("./helpers/settings-component-fixture.js");
  const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");
  const html = OsSettingsShell.prototype.renderSidebarSections.call({
    panelsMetadata: [
      { id: "appearance", label: "Appearance", position: 10 },
      { id: "about", label: "About", position: 200 },
      { id: "recent-changes", label: "Recent Changes", position: 990 },
      { id: "updates", label: "Updates", position: 5 },
      { id: "brand-new-panel", label: "Brand New", position: 1 },
    ],
    isPanelVisible: () => true, escapeHtml: (s) => String(s), t: (s) => s,
    renderSidebarButton: (panel) => `[${panel.id}]`,
  });
  const sections = [...html.matchAll(/data-section="([^"]+)"/gu)].map((m) => m[1]);
  assert.equal(sections.at(-1), "system");
  const items = [...html.matchAll(/\[([a-z-]+)\]/gu)].map((m) => m[1]);
  assert.equal(items.at(-1), "about");
});
