// The Assistant as full voice control for accessibility. Every accessibility setting is a
// generated `setting:<group>.<key>` catalogue entry (settings-schema.json -> buildCatalogue), so
// what a person says by need must find that entry first. The settings entries are rebuilt here from
// the current schema, among everything else the installed catalogue holds, so this test does not
// depend on catalogue.json having been regenerated.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { buildCatalogue } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { loadSettingsSchema, valueSchema } from "../src/server/helpers/os-config/SettingsSchema.js";

const schema = await loadSettingsSchema();
const settings = Object.entries(schema.groups).flatMap(([group, spec]) =>
  Object.entries(spec.settings).map(([key, item]) => ({ group, key, spec: item, value: valueSchema(item) })));
const fresh = buildCatalogue({ settings }).entries;
const installed = await new AgentCatalogue().load();
const catalogue = await new AgentCatalogue({
  document: { apps: installed.apps, entries: [...installed.entries.filter((e) => e.source !== "setting"), ...fresh] },
  installed: null,
}).load();

// Every accessibility control a person may need, including reduce motion (an appearance setting).
const A11Y_SETTINGS = [
  "accessibility.magnifier", "accessibility.magnifierZoom", "accessibility.magnifierFollow", "accessibility.magnifierMode",
  "accessibility.magnifierLensSize", "accessibility.colorFilter", "accessibility.cursorSize", "accessibility.liveCaptions",
  "accessibility.liveCaptionsSource", "accessibility.screenReader", "appearance.reducedMotion",
];

const TABLE = [
  ["turn on the magnifier", "accessibility.magnifier"],
  ["everything is too small for me to read, zoom in on the screen", "accessibility.magnifier"],
  ["magnify the screen four times", "accessibility.magnifierZoom"],
  ["make the magnifier follow the keyboard", "accessibility.magnifierFollow"],
  ["make the magnifier follow the mouse again", "accessibility.magnifierFollow"],
  // Caret following (follow = focus, 2026-12-07): asked for by the text cursor, not by "focus".
  ["follow the text cursor", "accessibility.magnifierFollow"],
  ["make the magnifier follow where I type", "accessibility.magnifierFollow"],
  ["use a magnifying glass around the mouse instead", "accessibility.magnifierMode"],
  ["zoom the whole screen again, not just a lens", "accessibility.magnifierMode"],
  ["make the magnifying glass bigger", "accessibility.magnifierLensSize"],
  ["make the lens smaller", "accessibility.magnifierLensSize"],
  ["I cannot tell red from green", "accessibility.colorFilter"],
  ["invert the colours", "accessibility.colorFilter"],
  ["make the mouse pointer bigger", "accessibility.cursorSize"],
  ["I keep losing the mouse pointer", "accessibility.cursorSize"],
  ["turn on live captions", "accessibility.liveCaptions"],
  ["caption what people around me say", "accessibility.liveCaptionsSource"],
  ["read the screen to me", "accessibility.screenReader"],
  ["turn on the screen reader", "accessibility.screenReader"],
  ["turn off the animations", "appearance.reducedMotion"],
  ["the movement on screen makes me dizzy", "appearance.reducedMotion"],
  ["less motion on screen please", "appearance.reducedMotion"],
];

test("every accessibility control is a setting entry the Assistant can find, read and change", () => {
  for (const id of A11Y_SETTINGS) {
    const entry = catalogue.byId.get(`setting:${id}`);
    assert.ok(entry, `setting:${id} is in the catalogue`);
    assert.ok(entry.intents.length > 1, `setting:${id} has words people use`);
    assert.ok(entry.input.properties.value, `setting:${id} takes a value`);
  }
  const covered = new Set(TABLE.map(([, id]) => id));
  assert.deepEqual(A11Y_SETTINGS.filter((id) => !covered.has(id)), [], "each control is asked for below");
});

test("requests by need find the accessibility setting first", () => {
  const misses = TABLE.map(([q, want]) => [q, `setting:${want}`, catalogue.find(q, { limit: 3, guides: 0 }).entries.map((e) => e.id)])
    .filter(([, want, got]) => got[0] !== want);
  assert.deepEqual(misses, []);
});

// Zooming is the magnifier's; a size that is wrong all the time is a size setting's. The other one stays among the
// answers, so the Assistant can offer it.
test("zoom finds the magnifier, a wrong size finds the size setting, and each sees the other", () => {
  const first = (q) => catalogue.find(q, { limit: 3, guides: 0 }).entries.map((e) => e.id);
  for (const q of ["zoom in please", "I can't read this, zoom in", "zoom in on this part of the screen"]) assert.equal(first(q)[0], "setting:accessibility.magnifier", q);
  for (const q of ["everything is tiny on this monitor", "make the screen bigger please", "all the icons are too small for me"]) assert.equal(first(q)[0], "setting:display.scale", q);
  assert.equal(first("this text is much too small")[0], "setting:appearance.uiFontSize");
  assert.ok(first("everything is too small to read").includes("setting:accessibility.magnifier"));
  assert.ok(first("everything is too small for me to read, zoom in on the screen").includes("setting:display.scale"));
});

test("the follow setting says the text cursor is followed too", () => {
  const entry = catalogue.byId.get("setting:accessibility.magnifierFollow");
  assert.match(entry.description, /text cursor/u);
});
