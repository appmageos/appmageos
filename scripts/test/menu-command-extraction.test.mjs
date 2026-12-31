import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { extractMenuCommandIds } from "../lib/extract-menu-commands.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
test("menu IDs require their own callback, never a neighbouring action", () => {
  const source = `const menu = [
    { id: 'terminal.close-tab', commandId: 'terminal.tab.close' },
    { label: 'Other', action: () => {} },
    { id: 'example.real', action: () => { throw Error('must not execute'); } },
    { id: 'example.bound', commandId: 'example.real', action: () => {} },
    { 'id': 'example.method', action() {} },
    { id: 'example.not-callable', action: null },
    { id: 'example.dynamic', ...unknown, action: () => {} }
  ]; // { id: 'example.comment', action: () => {} }
  const text = "{ id: 'example.string', action: () => {} }";`;
  assert.deepEqual(extractMenuCommandIds(source, root), ["example.method", "example.real"]);
});

test("Terminal's Close Tab entry, which asks the person, is not a second callable command", async () => {
  const source = await readFile(new URL("../../subsystems/web-runtime/apps/terminal/src/client/components/OsTerminalApp.js", import.meta.url), "utf8");
  assert.match(source, /\{ labelKey: "Close Tab"[^\n]*action: \(\) => this\.closeTab\(/u);
  assert.ok(source.includes('id: "terminal.tab.close"'), "an agent closes a tab with this command");
  assert.equal(extractMenuCommandIds(source, root).includes("terminal.close-tab"), false);
});
