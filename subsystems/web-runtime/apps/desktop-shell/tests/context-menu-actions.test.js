// Every action a desktop menu offers is one the desktop carries out: an entry nobody handles does nothing when pressed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/client/components/desktop/OsDesktopRoot.js", import.meta.url), "utf8");

test("every menu entry's action has its case, and none runs a command line", () => {
  const offered = [...source.matchAll(/\btype: "(?:action|instance)",[^{}]*?\baction: "([a-z_]+)"/gu)].map((match) => match[1]);
  const handled = new Set([...source.matchAll(/\bcase "([a-z_]+)":/gu)].map((match) => match[1]));
  assert.ok(offered.length > 10);
  assert.deepEqual(offered.filter((action) => !handled.has(action)), []);
  assert.doesNotMatch(source, /executeCommand/u);
});
