// The keyring's prompts (keyring spec §7.5). Their details come from any Secret Service client (a
// collection label, an item label, a process name), so the privileged overlay shows them as text.
// Found 2026-12-12: CreateCollection with a label of markup rendered it as HTML in the shell.
// Found 2026-12-23: the prompt drew its own see-through card, so the window behind showed through
// the question. It is the shared dialog now, with the shared opaque card.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument } from "../../installer/tests/helpers/mini-dom.js";
import { OsKeyringPrompt } from "../src/client/components/overlays/OsKeyringPrompt.js";
import { OsUnifiedDialog } from "../src/client/components/overlays/OsUnifiedDialog.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

const HOSTILE = `<img src=x onerror="fetch('/api/keyring/sync')">`;

function open(t, promptType, details) {
  const had = { document: globalThis.document, window: globalThis.window };
  const doc = new MiniDocument();
  globalThis.document = doc;
  const closed = [];
  globalThis.window = { dispatchEvent: event => closed.push(event.type) };
  t.after(() => { Object.assign(globalThis, had); });
  const prompt = Object.create(OsKeyringPrompt.prototype);
  const answers = [];
  prompt.t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
  prompt.rpc = async (method, payload) => { if (method === "KeyringRpc.respondToPrompt") answers.push(payload); return {}; };
  Object.defineProperty(prompt, "log", { value: { info() {}, warn() {}, error() {}, debug() {} } });
  prompt.element = doc.createElement("section");
  doc.body.append(prompt.element);
  prompt.activate({ props: { promptId: "p1", promptType, details } });
  const press = action => prompt.element.querySelector(`[data-action="${action}"]`).click();
  return { prompt, answers, closed, press, root: prompt.element };
}

for (const [promptType, details] of [
  ["create", { label: HOSTILE }],
  ["unlock", { name: HOSTILE, path: "/x.db" }],
  ["authorize", { type: "read_secret", collection: HOSTILE, itemLabel: HOSTILE, callerName: HOSTILE }],
]) {
  test(`the ${promptType} prompt shows client-supplied details as text`, t => {
    const { root } = open(t, promptType, details);
    assert.equal(root.querySelector("img"), null);
    assert.ok(root.querySelector(".oud-message").textContent.includes(HOSTILE));
  });
}

test("the prompt is the shared dialog's opaque card, over a page dimmed like behind any dialog", t => {
  const { root } = open(t, "unlock", { name: "Login" });
  assert.equal(root.children[0].className, "oud-card");
  assert.equal(OsKeyringPrompt.styles, OsUnifiedDialog.styles);
  assert.doesNotMatch(OsKeyringPrompt.ownStyles, /background|backdrop-filter|\.os-btn|\.os-input/u, "no look of its own");
  assert.match(OsSystemOverlay.styles, /\.container-dialog,\n\s*\.container-keyring-prompt,/u, "the same full-screen, dimmed place");
});

test("Enter starts on the safe answer, and only a person can allow", t => {
  const { root, answers, press } = open(t, "authorize", { type: "read_secret", collection: "Login", itemLabel: "Mail", callerName: "curl" });
  assert.equal(document.activeElement.dataset.action, "cancel");
  assert.ok(root.querySelector('[data-action="allow-once"]').closest("[data-human-only]"));
  press("allow-once");
  press("cancel");
  assert.deepEqual(answers, [{ promptId: "p1", action: "allow", duration: "once", passphrase: "" }], "one answer");
});

test("two different passphrases are not accepted, and the message goes when typing again", t => {
  const { prompt, root, answers, press } = open(t, "create", { label: "Work" });
  press("confirm");
  assert.equal(root.querySelector(".okp-error").textContent, "Enter a passphrase.");
  prompt.fields[0].value = "one";
  prompt.fields[1].value = "two";
  press("confirm");
  assert.equal(root.querySelector(".okp-error").textContent, "The passphrases don't match.");
  assert.deepEqual(answers, []);
  prompt.fields[1].value = "one";
  press("confirm");
  assert.equal(answers[0].passphrase, "one");
});

test("closing the prompt answers no, once, and leaves nothing typed in the page", t => {
  const { prompt, root, answers } = open(t, "unlock", { name: "Login" });
  prompt.fields[0].value = "typed";
  prompt.deactivate();
  assert.deepEqual(answers.map(answer => [answer.action, answer.passphrase]), [["deny", ""]]);
  assert.equal(root.children.length, 0);
  prompt.deactivate();
  assert.equal(answers.length, 1);
});

test("the default keyring has no passphrase, so its prompt asks for none", t => {
  const { root, answers, press } = open(t, "unlock", { name: "Default Keyring", opensWithoutPassphrase: true });
  assert.equal(root.querySelector("input"), null);
  assert.equal(document.activeElement.dataset.action, "cancel");
  assert.ok(root.querySelector('[data-action="confirm"]').closest("[data-human-only]"));
  press("confirm");
  assert.deepEqual(answers, [{ promptId: "p1", action: "allow", duration: "once", passphrase: "" }]);
});
