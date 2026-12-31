import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../src/client/components/overlays/OsContextMenu.js", import.meta.url), "utf8");
const styles = source.slice(source.indexOf("OsContextMenu.styles = `"));

test("a disabled entry of the shared menu looks disabled, also under the pointer", () => {
  assert.match(source, /btn\.disabled = Boolean\(item\.disabled\)/);
  const at = styles.indexOf(".menu-item:disabled,");
  assert.ok(at > 0, "there is a rule for disabled entries");
  const rule = styles.slice(at, styles.indexOf("}", at));
  assert.match(rule, /\.menu-item:disabled:hover/);
  assert.match(rule, /opacity: 0\.\d+/);
  assert.match(rule, /cursor: default/);
  assert.ok(at > styles.indexOf(".menu-item:hover {"), "it comes after the hover rule");
});
