import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

// Office works without a network, and opening a document tells nobody. The browser test print.mjs watches the real requests.

const client = new URL("../src/client/", import.meta.url);

test("no style sheet of Office loads anything from another server", async () => {
  for (const name of (await readdir(new URL("vendor/", client))).filter(name => name.endsWith(".css"))) {
    const css = await readFile(new URL(`vendor/${name}`, client), "utf8");
    assert.deepEqual(css.match(/@import[^;]{0,120}|url\(\s*["']?(?:https?:)?\/\/[^)]{0,120}/giu) || [], [], name);
  }
});

test("the bundled Writer editor keeps the changes made here (vendor/NOTICE.md)", async () => {
  const editor = await readFile(new URL("vendor/entry-writer.js", client), "utf8");
  assert.match(editor, /no font server learns which fonts a document uses\n\s*return false;/u);
  assert.doesNotMatch(editor, /push\(\{ action: "translate/u, "the menu for selected text sends it to no website");
  for (const used of ["tallRow(e2, t3, i7, n2, a4)", "keepPieceOfRow(x8, e2.rowPiece)", "x: floatingTableX(e2, l6, n2, r2), y: m10", "standsLower(C5, M5, p7)", "i12.noRoomBeside = Math.max(before, behind) < 96 || leavesPaper(i12, u19, pages?.[o7])", "uh(H24, pe7, pagesOfBlocks(H24", "floatingTableBelow(e2, u8, pageRoom(n2))", "jt as paintPage", "ts as clearPage"]) assert.ok(editor.includes(used), `text runs off the paper without ${used}`);
  assert.equal(editor.match(/AppMageOS change/gu).length, 39);
});
