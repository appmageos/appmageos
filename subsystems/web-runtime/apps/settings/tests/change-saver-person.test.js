// "Saved" or the reason of a failure is shown for every change a person makes on a page that saves itself, however the change
// was made: through a list that stood open for a while, or by a screen reader, which presses a control without mouse or key.
import test from "node:test";
import assert from "node:assert/strict";
import { SettingsChangeSaver } from "../src/client/components/SettingsChangeSaver.js";

/** A page container that delivers events as a browser does: the container's capture listeners before the control's own. */
function page(saver) {
  const listeners = [];
  saver.bind({ addEventListener: (type, run, capture = false) => listeners.push({ type, run, capture: capture === true || capture?.capture === true }) });
  return (control) => {
    const event = { type: "change", target: { closest: () => null } };
    for (const { type, run, capture } of listeners) if (type === "change" && capture) run(event);
    const answer = control();
    for (const { type, run, capture } of listeners) if (type === "change" && !capture) run(event);
    return answer;
  };
}

for (const [what, call, said] of [
  ["a failed save says why", () => Promise.reject(new Error("raw text of the server")), "error"],
  ["a save says Saved", () => Promise.resolve({ ok: true }), "success"],
]) {
  test(`A change without mouse or key: ${what}`, async () => {
    const shown = [], shell = { activeTab: "desktop-behavior", activePanelInstance: { constructor: { immediate: true } }, log: { warn() {} }, showStatus: (text, type) => shown.push({ text, type }) };
    const saver = new SettingsChangeSaver(shell, { now: () => 1_000_000 });
    const change = page(saver);
    await change(() => saver.watch("OSConfigurationRpc.setSetting", call())).catch(() => {});
    assert.deepEqual(shown.map((line) => line.type), [said]);
    assert.doesNotMatch(shown[0].text, /raw text/u);
  });
}

test("A page that writes on its own, without a change by a person, says nothing", async () => {
  const shown = [], shell = { activePanelInstance: { constructor: { immediate: true } }, log: { warn() {} }, showStatus: (text) => shown.push(text) };
  const saver = new SettingsChangeSaver(shell, { now: () => 1_000_000 });
  page(saver);
  await saver.watch("OSConfigurationRpc.setSetting", Promise.resolve({ ok: true }));
  assert.deepEqual(shown, []);
});
