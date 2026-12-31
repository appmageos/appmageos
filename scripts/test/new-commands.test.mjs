// A command that is new since the last release brings its guide, an everyday request, a test and a changelog line.
import test from "node:test";
import assert from "node:assert/strict";
import { namedInTest, newCommandProblems, ownSentenceProblems, sectionText, since } from "../lib/new-commands.mjs";

const lamp = { id: "app:org.appmage.Lamp:lamp.light.set", source: "app-command", app: "org.appmage.Lamp", field: "setLight" };
const guide = { id: "guide:org.appmage.Lamp/usage#light", kind: "guide", source: "guide", text: "Light\nTurn the light on or off with the switch." };
const row = { say: ["turn the light on"], guide: "org.appmage.Lamp/usage#light", changelog: "a lamp with a switch" };
const facts = (more = {}) => ({ entries: [lamp, guide], released: new Set(), rows: { [lamp.id]: row }, find: () => [lamp.id],
  tests: [{ app: "org.appmage.Lamp", text: "await app.setLight({ on: true })" }], changelog: "## [Unreleased]\n- **A lamp with a switch.**\n\n## [0.3.1]\n- Old things.\n", release: "v0.3.1", ...more });
const said = (more) => newCommandProblems(facts(more)).join("\n");

test("a new command that brought everything passes; a released, hidden or guide entry is not asked", () => {
  assert.equal(said(), "");
  assert.equal(said({ rows: {}, tests: [], released: new Set([lamp.id]) }), "");
  assert.equal(said({ rows: {}, tests: [], entries: [{ ...lamp, hidden: "for a person only" }] }), "");
});

test("each missing part is named, with what to add and where", () => {
  const nothing = newCommandProblems(facts({ rows: {}, tests: [] }));
  assert.equal(nothing.length, 4); assert.ok(nothing.every((line) => line.startsWith(`${lamp.id}: `)));
  assert.match(said({ find: () => ["a", "b", "c", "d", lamp.id] }), /"turn the light on" does not find it \(4 entries are shown\)/u);
  assert.match(said({ rows: { [lamp.id]: { ...row, guide: "org.appmage.Lamp/usage#colour" } } }), /the guide has no section org\.appmage\.Lamp\/usage#colour/u);
  assert.match(said({ entries: [lamp, { ...guide, text: "Colour\nChoose a colour." }] }), /no paragraph of the section \S+ speaks about it/u);
  assert.match(said({ tests: [{ app: "org.appmage.Other", text: "app.setLight()" }] }), /no test uses it/u);
  assert.match(said({ changelog: "## [Unreleased]\n- Something else.\n\n## [0.3.1]\n- A lamp with a switch.\n" }), /CHANGELOG\.md has no line with "a lamp with a switch" under \[Unreleased\]/u);
});

test("a released command's request must go on finding it, and a row of a command that is gone is told", () => {
  const released = new Set([lamp.id]);
  assert.match(said({ released, find: () => [] }), /does not find it/u);
  assert.match(said({ released, rows: { "cmd:lamp old": row } }), /cmd:lamp old: in .* there is no such command/u);
});

test("a test uses a command by its id, its os-cfg words or its field; a longer name is another command", () => {
  const cmd = { id: "cmd:lamp dim" };
  assert.ok(namedInTest(cmd, [{ text: '["lamp dim 5", "LampRpc.dim"]' }])); assert.ok(!namedInTest(cmd, [{ text: "lamp dimmer" }]));
  assert.ok(!namedInTest(lamp, [{ text: '"lamp.light.set-all"' }])); assert.ok(namedInTest(lamp, [{ text: '"lamp.light.set"' }]));
  assert.ok(namedInTest(lamp, [{ app: lamp.app, text: 'await w.run("setLight", {})' }]));
});

test("a section ends where the next one begins, and only what is above the last release counts", () => {
  const text = "# Lamp\nIntro.\n## Light\nOn.\n### More\nOff.\n## Colour\nRed.\n";
  assert.match(sectionText(text, "light"), /On\.[\s\S]*Off\./u); assert.doesNotMatch(sectionText(text, "light"), /Red/u);
  assert.equal(sectionText(text, "sound"), ""); assert.match(sectionText(text), /Intro/u);
  assert.equal(since("# Changelog\n\n## [Unreleased]\n\n## [0.4.0]\n- x\n\n## [0.3.1]\n- y\n", "v0.3.1").includes("- x"), true, "also while a release is being built");
  assert.equal(since("## [Unreleased]\n- x\n\n## [0.3.1]\n- y\n", "v0.3.1").includes("- y"), false);
});

test("the guide speaks about a command in one paragraph or list item, not in words scattered over the section", () => {
  assert.match(said({ entries: [lamp, { ...guide, text: "Turn the page.\n\nA light colour.\n- Print it." }] }), /no paragraph of the section/u);
  assert.doesNotMatch(said({ entries: [lamp, { ...guide, text: "Turn the page.\n- Turn the light on with the switch.\n- Print it." }] }), /no paragraph/u);
});

test("every command's own sentences find it, a released one's too", () => {
  const entries = [{ ...lamp, intents: ["turn the light on", "light"] }, { ...lamp, id: "cmd:lamp hidden", hidden: "covered", intents: ["x"] }];
  assert.deepEqual(ownSentenceProblems(entries, () => [lamp.id]), []);
  const lost = ownSentenceProblems(entries, (say) => (say === "light" ? ["a", "b", "c", "d", lamp.id] : [lamp.id]));
  assert.equal(lost.length, 1); assert.match(lost[0], /its own sentence "light" does not find it/u);
});
