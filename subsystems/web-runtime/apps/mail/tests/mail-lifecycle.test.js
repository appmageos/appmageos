import test from "node:test";
import assert from "node:assert/strict";
import { MailStateStore } from "../src/client/MailStateStore.js";
import { MailComposerModal } from "../src/client/components/MailComposerModal.js";

test("Mail store releases its exact socket listeners, and a check that ends after it was closed changes nothing", async () => {
  const listeners = new Map();
  const socket = { on(event, callback) { listeners.set(event, callback); }, off(event, callback) { if (listeners.get(event) === callback) listeners.delete(event); } };
  let finish, calls = 0;
  const store = new MailStateStore({ socket, rpc: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); } });
  assert.equal(listeners.size, 2);
  const checked = store.syncNow();
  store.destroy();
  assert.equal(listeners.size, 0);
  finish({ success: true, accounts: [] });
  await checked;
  assert.equal(calls, 1, "nothing is asked for a closed window");
});

test("A late editor script cannot recreate an editor after its composer is destroyed", async () => {
  const priorDocument = globalThis.document, priorWindow = globalThis.window;
  let script, created = 0;
  const editor = { innerHTML: "", removeAttribute() {} };
  const container = { style: {}, querySelector: () => editor, remove() {} };
  globalThis.document = { createElement: () => container, head: { appendChild(value) { script = value; } } };
  globalThis.window = { DOMPurify: { addHook() {}, removeHook() {}, sanitize: (html) => html } };
  try {
    const composer = new MailComposerModal({ subscribe: () => () => {} }, null);
    composer.isRendered = true;
    const pending = composer._mountTipTapEditor({}, () => {});
    composer.destroy();
    window.TipTap = { StarterKit: {}, Editor: class { constructor() { created++; } } };
    script.onload(); await pending;
    assert.equal(created, 0, "Editor recreated after teardown");
  } finally { globalThis.document = priorDocument; globalThis.window = priorWindow; }
});
