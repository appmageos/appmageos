// The Studio window is for a person: nothing in it sends them to a terminal, and a mode it offers is one that works.
import { test, expect } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { MODES, StudioTabs } from "../src/client/tabs/StudioTabs.js";
import { modeSchema } from "../src/client/studio-schemas.js";

const client = new URL("../src/client/", import.meta.url);

test("no text of the window names os-cfg or a terminal", async () => {
  const said = [];
  for (const file of (await readdir(client, { recursive: true })).filter(f => f.endsWith(".js"))) {
    const source = await readFile(new URL(file, client), "utf8");
    for (const m of source.matchAll(/\bt\(\s*(["'`])((?:(?!\1).)*)\1/gsu)) if (/os-cfg|terminal|coming next/iu.test(m[2])) said.push(`${file}: ${m[2]}`);
  }
  expect(said).toEqual([]);
});

test("every mode offered has its panel, and a window saved in a mode that is not built opens in Edit", async () => {
  const tab = await readFile(new URL("tabs/ProjectTab.js", client), "utf8");
  for (const mode of MODES) expect(tab).toContain(`data-mode-panel="${mode}"`);
  expect(modeSchema.properties.mode.enum).toEqual(MODES);
  expect(tab).not.toContain("hourglass");
  const back = StudioTabs.restore({ v: 1, active: 0, tabs: [{ kind: "project", project: "a", mode: "review" }] }, null);
  expect(back.active.mode).toBe("edit");
});
