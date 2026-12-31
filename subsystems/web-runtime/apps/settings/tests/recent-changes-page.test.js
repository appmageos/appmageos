// Recent changes: plain names instead of stored keys, and every answer of an undo in the person's words.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";

ownGlobals({ window: globalThis, document: { getElementById: () => ({}) } });
const { default: RecentChangesPanel } = await import("../src/client/components/panels/RecentChangesPanel.js");
const entry = (group, changes, more = {}) => ({ id: "0a1b2c3d", at: "2026-12-25T04:00:00.000Z", by: "you", group, changes, ...more });
const page = async (changes, undo) => {
  const calls = [], shell = countingShell({ rpc: async (method, params) => { calls.push([method, params]); if (method.endsWith("listSettingsChanges")) return changes; if (undo instanceof Error) throw undo; return undo; } });
  const panel = new RecentChangesPanel(), container = fakeContainer();
  await panel.render(shell, container);
  return { panel, shell, calls, container, words: container.innerHTML.replace(/<[^>]*>/gu, " ") };
};
const ai = entry("ai", [{ setting: "ai.privileged", from: "{\"askEveryTime\":true}", to: "{\"askEveryTime\":false}" }]);

test("a change is named by its setting or its page, never by its stored key", async () => {
  const { words } = await page({ changes: [ai, entry("appearance", [{ setting: "appearance.themeId", label: "Desktop style", from: "\"orion\"", to: "\"mac\"", fromName: "Orion", toName: "Mac" }])] });
  assert.match(words, /AI Agent/u);
  assert.match(words, /Desktop style\s+Orion → Mac/u);
  assert.doesNotMatch(words, /ai\.privileged|askEveryTime|themeId|"/u);
});

test("each answer of an undo has its own translated sentence, and a program's text is never shown", async () => {
  const translated = JSON.parse(await readFile(new URL("../../system-ui-server/src/client/i18n/es.json", import.meta.url), "utf8")), said = new Set();
  for (const answer of [{ ok: true }, { ok: true, skipped: [{}] }, ...["ALREADY_UNDONE", "UNKNOWN_CHANGE", "NOTHING_RESTORED", "PERSON_ONLY", "OTHER"].map((code) => ({ ok: false, code, error: "raw text" })), new Error("raw text")]) {
    const { panel, shell, calls } = await page({ changes: [ai] }, answer);
    await panel.undo(ai.id, fakeElement());
    assert.deepEqual(calls[1], ["OSConfigurationRpc.undoSettingsChange", { id: ai.id }]);
    const [{ text, type }] = shell.statuses;
    assert.equal(type === "success", answer.ok === true);
    assert.ok(translated[text] && translated[text] !== text, text);
    said.add(text);
  }
  assert.equal(said.size, 7);
});

test("a list that was not read is not shown as empty", async () => {
  await assert.rejects(page({ ok: false }));
  assert.match((await page({ changes: [] })).words, /No recent changes/u);
});
