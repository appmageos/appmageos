// Settings › About: the welcome tour row describes tour v2 (Spark, the real controls, the wake word) with no step
// count that drifts, "Take the tour" starts it from the beginning, and "Continue the tour" resumes it, its tooltip
// counting the step as the tour card does (review 2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: AboutPanel } = await import("../src/client/components/panels/AboutPanel.js");

function button() {
  const listeners = {};
  return { hidden: true, disabled: false, title: "", listeners, addEventListener: (type, fn) => { listeners[type] = fn; } };
}

async function bind(state) {
  const calls = [];
  const shell = {
    t: (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, k) => String(vars[k])),
    rpc: async (method, params) => { calls.push([method, params]); return method.endsWith("getWelcomeTourState") ? state : { ok: true }; },
    log: { warn: () => {} },
  };
  const panel = new AboutPanel();
  panel.shell = shell;
  const start = button();
  const resume = button();
  const container = { querySelector: (sel) => (sel === "#about-start-tour" ? start : sel === "#about-resume-tour" ? resume : null) };
  await panel.bindEvents(shell, container);
  return { calls, start, resume };
}

test("the About row describes tour v2 without a step count", async () => {
  const source = await readFile(new URL("../src/client/components/panels/AboutPanel.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Six short steps/u);
  assert.match(source, /A short guided tour with Spark\./u);
  assert.match(source, /wake word/u);
  const i18n = new URL("../../system-ui-server/src/client/i18n/", import.meta.url);
  const key = "A short guided tour with Spark. It points at the real controls (search, the dock and tray, Quick Settings, the Assistant, Settings and the App Center) so you can try each one, and helps you turn on the wake word.";
  for (const lang of ["en", "es", "ta", "hi", "ar"]) {
    const table = JSON.parse(await readFile(new URL(`${lang}.json`, i18n), "utf8"));
    assert.ok(typeof table[key] === "string" && table[key].length > 0, `${lang} has the new description`);
  }
});

test("Take the tour starts from the beginning; Continue resumes, counted as the card counts it", async () => {
  const { calls, start, resume } = await bind({ ok: true, seen: true, completed: false, step: 3, count: 8, position: 2, shown: 7, canResume: true });
  assert.equal(resume.hidden, false);
  assert.equal(resume.title, "Step 3 of 7", "the person's step, not the stored index of all eight");
  await start.listeners.click();
  await resume.listeners.click();
  assert.deepEqual(calls.slice(1), [["DesktopWindowRpc.startWelcomeTour", {}], ["DesktopWindowRpc.startWelcomeTour", { resume: true }]]);
});

test("nothing to continue: Continue stays hidden", async () => {
  const { resume } = await bind({ ok: true, seen: true, completed: true, step: null, count: 8, position: null, shown: 7, canResume: false });
  assert.equal(resume.hidden, true);
});
