// Every text Draw shows is translated. "Export JSON", the line styles and the names of the keys were
// English in every language.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { drawnApp } from "./helpers/draw-screen.js";

const languages = await Promise.all(["es", "ar", "ta", "hi"].map(async (code) => [code, JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${code}.json`, import.meta.url), "utf8"))]));

test("every text on Draw's screen exists in every language", async () => {
  const { app, hotkeys, buttons } = await drawnApp();
  const source = await readFile(new URL("../src/client/components/OsDrawApp.js", import.meta.url), "utf8");
  const labels = (items) => items.flatMap((item) => [item.labelKey, ...labels(item.children || [])]);
  const texts = new Set([...source.matchAll(/\bt\("((?:[^"\\]|\\.)+)"/gu)].map((match) => match[1]));
  for (const text of [...labels(app.menuModel), ...buttons.map((b) => b.title), ...[...hotkeys.values()].map(({ label }) => label)]) if (text) texts.add(text);
  assert.ok(texts.size > 60);
  for (const [code, words] of languages) assert.deepEqual([...texts].filter((text) => !words[text]), [], code);
});

test("the line styles and the keys' names go through the translation", async () => {
  const { made, hotkeys } = await drawnApp({ t: (text) => `«${text}»` });
  const options = made.filter((node) => node.tagName === "OPTION").map((node) => node.textContent);
  assert.deepEqual(options, ["─── «Solid»", "- - - «Dashed»", "··· «Dotted»"]);
  for (const [keys, { label }] of hotkeys) assert.match(label, /^«/u, keys);
});
