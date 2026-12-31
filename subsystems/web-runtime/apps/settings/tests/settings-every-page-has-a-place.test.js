// Every page of Settings stands in a named group of the navigation. A page that is in none ends up under "Other",
// where nobody looks for it (Windows and snapping, Accessibility).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

const panels = new URL("../src/client/components/panels/", import.meta.url);

test("no page of Settings is left to the group Other, and none stands in two groups", async () => {
  const shell = await readFile(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  const block = shell.slice(shell.indexOf("const SETTINGS_NAV_SECTIONS = ["), shell.indexOf("\n];"));
  const placed = [...block.matchAll(/panels: \[([^\]]*)\]/gu)].flatMap(([, list]) => [...list.matchAll(/"([^"]+)"/gu)].map(([, id]) => id));
  assert.deepEqual(placed.filter((id, at) => placed.indexOf(id) !== at), []);
  const ids = [];
  for (const name of (await readdir(panels)).filter((file) => file.endsWith("Panel.js"))) {
    const id = /static id = ["']([^"']+)["']/u.exec(await readFile(new URL(name, panels), "utf8"))?.[1];
    if (id) ids.push(id);
  }
  assert.ok(ids.length > 40, "the pages were found");
  assert.deepEqual(ids.filter((id) => !placed.includes(id)), []);
});
