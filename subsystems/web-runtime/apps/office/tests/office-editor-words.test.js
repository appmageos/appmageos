// The document editor is third-party code with words of its own: they are given in the person's language, by the names
// the editor uses. A name it no longer has (after an update of the bundle) would show English again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { writerWords } from "../src/client/components/writer/WriterWords.js";
import { extractKeysFromContent } from "../../../../../scripts/i18n-tool.js";

const read = file => readFile(new URL(file, import.meta.url), "utf8");
/** The editor's English words, read from its bundle. */
async function editorWords() {
  const code = await read("../src/client/vendor/entry-writer.js"), start = code.indexOf('{ _lang: "en"');
  let depth = 0, end = start;
  for (let quote = ""; end < code.length; end += 1) {
    const letter = code[end];
    if (quote) { if (letter === "\\") end += 1; else if (letter === quote) quote = ""; continue; }
    if (/["'`]/u.test(letter)) quote = letter;
    else if (letter === "{") depth += 1;
    else if (letter === "}" && !(depth -= 1)) break;
  }
  return new Function(`return (${code.slice(start, end + 1)});`)();
}
const leaves = (words, at = "") => Object.entries(words).flatMap(([name, value]) => typeof value === "string" ? [[at + name, value]] : leaves(value, `${at}${name}.`));
const places = text => [...text.matchAll(/\{(\w+)[,}]/gu)].map(([, name]) => name).sort().join();

test("every word is one the editor asks for, with the same places for values", async () => {
  const theirs = new Map(leaves(await editorWords())), given = leaves(writerWords(text => text)).filter(([name]) => name !== "_lang");
  assert.ok(given.length > 150);
  assert.deepEqual(given.filter(([name]) => !theirs.has(name)).map(([name]) => name), []);
  assert.deepEqual(given.filter(([name, text]) => places(text) !== places(theirs.get(name))).map(([name]) => name), []);
});

test("the ribbons' names and hints, and the editor's words, are in the dictionaries", async () => {
  const [es, ...files] = await Promise.all(["../../system-ui-server/src/client/i18n/es.json", "../src/client/components/writer/WriterRibbonBar.js", "../src/client/components/sheets/SheetsRibbonBar.js",
    "../src/client/components/pdf/PdfRibbonBar.js", "../src/client/components/writer/WriterWords.js"].map(read));
  const dictionary = JSON.parse(es), keys = files.map(extractKeysFromContent);
  assert.ok(["Layout", "Track Changes", "Paste (Ctrl+V)"].every(key => keys[0].has(key)));
  assert.deepEqual(keys.flatMap(set => [...set]).filter(key => !dictionary[key]), []);
});
