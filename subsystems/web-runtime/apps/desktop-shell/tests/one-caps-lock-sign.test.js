import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { HIDE_WEBKIT_CAPS_LOCK_SIGN } from "../src/client/OneCapsLockSign.js";

const CLIENT = new URL("../src/client/", import.meta.url);

test("the rule doesn't rely on display, which WebKit sets itself as important", () => {
  assert.doesNotMatch(HIDE_WEBKIT_CAPS_LOCK_SIGN, /display\s*:/);
  assert.match(HIDE_WEBKIT_CAPS_LOCK_SIGN, /content: none !important/);
  assert.match(HIDE_WEBKIT_CAPS_LOCK_SIGN, /max-width: 0 !important/);
});

test("every page with a caps lock sign of its own takes WebKit's away, by the shared rule", async () => {
  const pages = [];
  for (const file of await readdir(CLIENT, { recursive: true })) {
    if (!file.endsWith(".js") || file.endsWith("OneCapsLockSign.js")) continue;
    const text = await readFile(new URL(file, CLIENT), "utf8");
    assert.doesNotMatch(text, /::-webkit-caps-lock-indicator/, `${file} writes the rule itself`);
    if (!/["\s]caps-lock-indicator/.test(text)) continue;
    pages.push(file);
    assert.match(text, /\$\{HIDE_WEBKIT_CAPS_LOCK_SIGN\}/, `${file} shows two signs`);
  }
  assert.ok(pages.length >= 3, `found only ${pages}`);
});
