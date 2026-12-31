// What is ours is translated, what a person or a maker wrote is not: app names, blueprints, and what the media library
// stores for "not known". The mark on the element decides which of them a language change touches.
import test from "node:test";
import assert from "node:assert/strict";
import { appName, appNameMark } from "../src/client/components/OsAppName.js";
import { blueprintWords } from "../../machines/src/client/BlueprintWords.js";
import { nameMark } from "../../media/src/client/MediaSearch.js";

const t = (text) => `«${text}»`;

test("the system's own apps are named in the person's language, installed ones as their maker named them", () => {
  const files = { id: "org.appmage.Files", name: "Files" }, other = { id: "com.example.Files", name: "Files" };
  assert.deepEqual([appName(files, t), appNameMark(files)], ["«Files»", ""]);
  assert.deepEqual([appName(other, t), appNameMark(other)], ["Files", "data-i18n-skip"]);
  assert.equal(appName({ appId: "org.appmage.Files", name: "Files" }, t), "«Files»");
  assert.equal(appName({ id: "com.example.X" }, t), "com.example.X");
});

test("a person's blueprints keep their words, their kind and missing words are ours", () => {
  assert.equal(blueprintWords({ id: "mine", metadata: { name: "Web", category: "web-database" } }, t).category, "«Web & Database»");
  const own = blueprintWords({ id: "mine", name: "Files", description: "Settings" }, t);
  assert.deepEqual([own.title, own.description, own.category, own.skipTitle, own.skipDescription], ["Files", "Settings", "«Custom Stack»", true, true]);
  const bare = blueprintWords({ id: "mine" }, t);
  assert.deepEqual([bare.title, bare.skipTitle, bare.skipDescription], ["«Blueprint»", false, false]);
});

test("an artist called \"Files\" is left alone; the library's own \"Unknown Artist\" follows the language", () => {
  assert.equal(nameMark("Files"), "data-i18n-skip");
  for (const ours of ["", null, undefined, "Unknown", "Unknown Artist", "Unknown Album"]) assert.equal(nameMark(ours), "", String(ours));
});
