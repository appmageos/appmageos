// Escape, a closed dialog or a lost one never counts as an answer, and Enter presses the button it is on.
import test from "node:test";
import assert from "node:assert/strict";
import { choiceAnswer } from "../../system-ui-server/src/client/core/AppDialogs.js";
import { DesktopComponentBase } from "../../system-ui-server/src/client/components/DesktopComponentBase.js";
import { dialog } from "./helpers/dialog-fixture.js";

const ACTIONS = [
  { id: "cancel", value: "cancel", label: "Cancel" },
  { id: "discard", value: "discard", label: "Don't Save", tone: "danger" },
  { id: "save", value: "save", label: "Save", primary: true },
];
const UNSAVED = { type: "choice", title: "Save changes?", message: "m", isDestructive: true, actions: ACTIONS };

test("every way of dismissing a dialog with its own buttons is its Cancel", async (t) => {
  const old = globalThis.window;
  t.after(() => { globalThis.window = old; });
  let answer;
  globalThis.window = { AppMageDialog: { request: async () => answer } };
  const base = Object.assign(Object.create(DesktopComponentBase.prototype), { t: (s) => s, config: {} });
  for (const [said, expected] of [[null, "cancel"], [undefined, "cancel"], [true, "cancel"], ["other", "cancel"], [{ cancelled: true }, "cancel"], ["cancel", "cancel"], ["discard", "discard"], ["save", "save"], [{ action: "save", payload: { value: "save" } }, "save"]]) {
    answer = said;
    assert.equal(await base.choiceDialog("m", { actions: ACTIONS }), expected, JSON.stringify(said));
  }
  assert.equal(choiceAnswer(null, [{ id: "a" }, { id: "b" }]), null, "no Cancel button: no answer");
  assert.equal(choiceAnswer("5", undefined), "5", "a plain list keeps its own value");
});

test("Escape is reported as a cancel", (t) => {
  const d = dialog(t, UNSAVED);
  d.key("Escape");
  assert.deepEqual([d.finished.at(-1).action, d.finished.at(-1).payload], ["cancel", { cancelled: true }]);
});

test("Enter leaves the focused button to press itself, and starts nothing destructive from anywhere else", async (t) => {
  const d = dialog(t, { type: "destructive", title: "Delete?", message: "m", labels: { primary: "Delete", secondary: "Cancel" } });
  await Promise.resolve();
  assert.equal(globalThis.document.activeElement, d.byAction("cancel"), "opens on Cancel");
  d.key("Enter");
  globalThis.document.activeElement = null;
  d.key("Enter");
  assert.equal(d.finished.length, 0);
  const u = dialog(t, UNSAVED);
  let taken = 0;
  globalThis.document.activeElement = u.byAction("discard");
  u.key("Enter", () => { taken += 1; });
  assert.equal(taken, 0, "the browser presses the focused button; the dialog does not swallow Enter");
});

test("Enter still confirms an ordinary question, and a typed one", (t) => {
  const d = dialog(t, { type: "confirm", title: "Go?", message: "m" });
  globalThis.document.activeElement = null;
  d.key("Enter");
  assert.equal(d.finished.at(-1).action, "confirm");
});
