// In Arabic the Calculator's keys read 9 8 7 and Phone's 3 2 1: the grids followed the page's direction.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");

test("one shared rule keeps number pads left to right", async () => {
  assert.match(await read("system-ui-server/src/client/assets/framework-base.css"), /\.os-number-pad \{ direction: ltr; \}/);
});

test("every number pad and the numbers typed on it use it", async () => {
  const pads = {
    "calculator/src/client/components/OsCalculatorApp.js": ["osa-calc-keypad-wrapper", "osa-calc-display-panel", "osa-calc-history-item-formula", "osa-calc-history-item-result"],
    "phone/src/client/components/OsPhoneApp.js": ["phone-keypad", "phone-dtmf-grid", "phone-dtmf-display"]
  };
  for (const [file, names] of Object.entries(pads)) {
    const source = await read(file);
    for (const name of names) assert.ok(source.includes(`"${name} os-number-pad"`), `${name} in ${file}`);
  }
});
