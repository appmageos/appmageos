// The page Mail shows before an account is connected, and the pane beside the list, take their colour from the theme:
// both were nearly black in the light one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/client/components/OsMailApp.js", import.meta.url), "utf8");
for (const name of ["mail-no-accounts-fullscreen-overlay", "mail-detail-pane"]) {
  test(`.${name} has no colour of its own`, () => {
    const background = source.match(new RegExp(`\\.${name} \\{[^}]*?background: ([^;]*);`, "u"))?.[1];
    assert.match(background, /var\(--os-surface-0/u);
    assert.doesNotMatch(background, /rgba?\(|#[0-9a-f]{3,8}\b/iu);
  });
}
