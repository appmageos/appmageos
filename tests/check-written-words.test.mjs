// The gate behind data-i18n-skip: it reads the pattern, so a new list in a new app is found too.
import test from "node:test";
import assert from "node:assert/strict";
import { findUnmarked } from "../scripts/check-written-words.mjs";

const words = (code) => findUnmarked(`export function draw(app, item, items, esc, t, node) {\n${code}\n}`).map((hit) => hit.word);

test("a person's word shown as it is needs a mark", () => {
  assert.deepEqual(words("return `<b>${esc(item.name)}</b>`;"), ["item.name"]);
  assert.deepEqual(words("return `<ul>${items.map((one) => `<li>${esc(one.title || t(\"Untitled\"))}</li>`).join(\"\")}</ul>`;"), ["one.title"]);
  assert.deepEqual(words("const name = item.displayName || item.email; return `<b>${esc(name)}</b>`;"), ["item.displayName"]);
  assert.deepEqual(words("node.textContent = item.subject;"), ["item.subject"]);
  assert.deepEqual(words("return `<select><option value=\"1\">${esc(item.name)}</option></select>`;"), ["item.name"]);
  assert.deepEqual(words("node.append(app.el(\"span\", \"row\", item.fileName));"), ["item.fileName"]);
});

test("a mark on the element, on one around it, under a condition or through { name } is enough", () => {
  for (const code of [
    "return `<b data-i18n-skip>${esc(item.name)}</b>`;",
    "return `<ul data-i18n-skip>${items.map((one) => `<li>${esc(one.title)}</li>`).join(\"\")}</ul>`;",
    "return `<b class=\"x\" ${item.name ? \"data-i18n-skip\" : \"\"}>${esc(item.name || t(\"Untitled\"))}</b>`;",
    "node.textContent = item.name; node.dataset.i18nSkip = \"\";",
    "node.append(app.el(\"span\", \"row\", { name: item.name }));",
    "return `<select><option value=\"1\" data-i18n-skip>${esc(item.name)}</option></select>`;",
    "return `<b ${appNameMark(app)}>${esc(app.name)}</b>`;",
    "app.html(`<b class=\"row-name\" data-i18n-skip></b>`); node.querySelector(\".row-name\").textContent = item.name;",
  ]) assert.deepEqual(words(code), [], code);
});

test("a mark that is closed again covers nothing after it", () => {
  assert.deepEqual(words("return `<b data-i18n-skip>${esc(item.name)}</b><i>${esc(item.title)}</i>`;"), ["item.title"]);
});

test("our own words, attributes, dates and counts are left alone", () => {
  for (const code of [
    "return `<b>${esc(t(item.name))}</b>`;",
    "return `<b title=\"${esc(item.name)}\">${items.length} ${esc(when(item.name))}</b>`;",
    "const label = t(\"Name\"); return `<b>${esc(label)}</b>`;",
    "return `<b>${esc(app.saveError.text)}</b>`;",
    "// label-ok: our own headings\n  return `<b>${esc(item.title)}</b>`;",
    "return `<b>${/* label-ok: our own headings */ esc(item.title)}</b>`;",
  ]) assert.deepEqual(words(code), [], code);
});

test("a reason written into the markup itself is found: the page would show it", () => {
  assert.deepEqual(words("return `<p>\n// label-ok: our own headings\n<b>${esc(t(item.title))}</b></p>`;"), ["a // label-ok comment that the page shows"]);
});

test("t(app.name) is found: an installed app called like one of our words would be renamed", () => {
  assert.deepEqual(words("return `<b>${esc(t(app.name || app.id))}</b>`;"), ["t(app.name)"]);
  assert.deepEqual(words("return node.show(this.t(app?.name));"), ["t(app?.name)"]);
  assert.deepEqual(words("return `<b ${appNameMark(app)}>${esc(appName(app, t))}</b>`;"), []);
});
