// B-DIALOG-1: a page's message has the keyboard on the button Enter should press. An alert had none,
// so Enter did nothing and the page waited.
import test from "node:test";
import assert from "node:assert/strict";
import { ScriptDialogPanel } from "../src/client/components/panels/ScriptDialogPanel.js";

function focusedIn(props, drawn = []) {
  let focused = null;
  const element = label => ({ label, style: {}, dataset: {}, children: [], append(...items) { this.children.push(...items); }, querySelector() { return this.inner ||= element("name"); }, addEventListener() {}, focus() { focused = this; }, select() {} });
  const answers = [], draw = [], prior = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = callback => draw.push(callback);
  try {
    new ScriptDialogPanel({ container: element("panel"), t: key => key, el: tag => { const made = element(tag); drawn.push(made); return made; }, button: (_class, label, press) => Object.assign(element(label), { press }), finish: (...answer) => answers.push(answer) })
      .render({ origin: "https://a.test", message: "m", ...props });
    draw.forEach(callback => callback());
  } finally { globalThis.requestAnimationFrame = prior; }
  focused?.press?.();
  return [focused?.label ?? null, answers[0]?.[0] ?? null];
}

test("Enter presses the button that answers the page", () => {
  assert.deepEqual(focusedIn({ dialogKind: "alert" }), ["OK", "ok"]);
  assert.deepEqual(focusedIn({ dialogKind: "confirm" }), ["OK", "ok"]);
  assert.equal(focusedIn({ dialogKind: "prompt" })[0], "input", "a question with a text field starts in the field");
});

test("where leaving would lose what was typed, Enter stays", () => {
  assert.deepEqual(focusedIn({ dialogKind: "beforeunload", confirmLabel: "Close Tab" }), ["Cancel", "cancel"]);
});

test("the page's name and words are marked, so a language change never rewords them", () => {
  const drawn = [];
  focusedIn({ dialogKind: "alert", message: "Open" }, drawn);
  assert.equal(drawn[0].inner.textContent, "a.test");
  assert.equal(drawn[0].inner.dataset.i18nSkip, "");
  assert.equal(drawn.find(item => item.textContent === "Open").dataset.i18nSkip, "");
});
