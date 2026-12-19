// Keyring spec §7.5 (project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md):
// prompt details come from any Secret Service client (a collection Label, an item label, a process
// name), so the privileged overlay shows them as text. Found 2026-12-12: CreateCollection with a
// Label of markup rendered it as HTML inside the desktop shell's keyring prompt.
import test from "node:test";
import assert from "node:assert/strict";
import { OsKeyringPrompt } from "../src/client/components/overlays/OsKeyringPrompt.js";

const HOSTILE = `<img src=x onerror="fetch('/api/keyring/sync')">`;

function render(promptType, details) {
  const prompt = Object.create(OsKeyringPrompt.prototype);
  const control = { addEventListener() {}, focus() {}, click() {} };
  let html = "";
  prompt.root = { set innerHTML(value) { html = value; }, get innerHTML() { return html; }, querySelector: () => control };
  prompt.t = text => text;
  prompt.promptData = { promptId: "p1", promptType, details };
  prompt.renderContent();
  return html;
}

for (const [promptType, details] of [
  ["create", { label: HOSTILE }],
  ["unlock", { name: HOSTILE, path: "/x.db" }],
  ["authorize", { type: "read_secret", collection: HOSTILE, itemLabel: HOSTILE, callerName: HOSTILE }],
]) {
  test(`the ${promptType} prompt renders client-supplied details as text`, () => {
    const html = render(promptType, details);
    assert.doesNotMatch(html, /<img/i);
    assert.match(html, /&lt;img src=x onerror=&quot;fetch\(&#39;\/api\/keyring\/sync&#39;\)&quot;&gt;/);
  });
}
