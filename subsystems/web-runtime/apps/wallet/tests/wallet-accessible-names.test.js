// A screen reader reads Wallet controls by name. Icon-only buttons (emoji) and fields
// whose visible label is not tied to them were read as "📋 button" or "edit text".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/client/components/OsWalletApp.js", import.meta.url), "utf8");

test("every Wallet button without words carries a spoken name", () => {
  const unnamed = [];
  for (const [, attrs, inner] of source.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/gu)) {
    const words = inner.replace(/<span aria-hidden="true">[\s\S]*?<\/span>/gu, "").replace(/<[^>]+>/gu, "");
    const spoken = /\$\{this\.t\(|[A-Za-z]{2}/u.test(words);
    if (!spoken && !/aria-label=/u.test(attrs)) unnamed.push(attrs.match(/class="([^"]+)"/u)?.[1] || attrs);
  }
  assert.deepEqual(unnamed, []);
});

test("emoji beside words is hidden from the screen reader", () => {
  for (const [, inner] of source.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gu)) {
    assert.doesNotMatch(inner.replace(/<span aria-hidden="true">[\s\S]*?<\/span>/gu, ""), /\p{Extended_Pictographic}/u, inner);
  }
});

test("Wallet fields are named, not just placeholdered", () => {
  for (const [tag] of source.matchAll(/<input [^>]*>/gu)) {
    if (/type="(hidden|checkbox|radio|file)"/u.test(tag)) continue;
    assert.match(tag, /aria-label=|id="/u, tag);
  }
});
