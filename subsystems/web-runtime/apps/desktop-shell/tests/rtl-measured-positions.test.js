// 2026-12-17: a place measured on the screen (getBoundingClientRect, a window's region) was written to
// `inset-inline-start`, which counts from the right in Arabic: the card showed up mirrored, away from its icon.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CaptureCard } from "../../screenshot/src/client/components/CaptureCard.js";
import { flashRects } from "../../system-ui-server/src/client/core/LiveDocument.js";

test("the recording frame sits on the recorded region in every language", () => {
  const card = Object.assign(Object.create(CaptureCard.prototype), { setRegion() {}, origin: () => ({ x: 0, y: 0 }), cssPerLogical: () => 1, element: {} });
  card.showFrame({ region: { x: 100, y: 50, width: 400, height: 300 } });
  assert.match(card.element.innerHTML, /style="left:97px;/u);
});

test("the highlight of a change sits on the changed text in every language", () => {
  const node = () => ({ style: {}, children: [], setAttribute() {}, appendChild(child) { this.children.push(child); }, remove() {} });
  const ownerDocument = { createElement: node, defaultView: { getComputedStyle: () => ({ position: "relative" }) } };
  const host = Object.assign(node(), { ownerDocument, scrollTop: 0, getBoundingClientRect: () => ({ left: 10, right: 500, top: 0 }) });
  const layer = flashRects(host, [{ left: 60, right: 160, top: 5, bottom: 25 }], { durationMs: 0 });
  assert.deepEqual([layer.children[0].style.left, layer.children[0].style.insetInlineStart], ["50px", undefined]);
});

test("the launcher's app menu and the markup text box use the measured place as it is", async () => {
  const source = path => readFile(new URL(path, import.meta.url), "utf8");
  assert.match(await source("../src/client/components/overlays/OsAppLauncher.js"), /menu\.style\.left = `\$\{Math\.max\(8, left\)\}px`/u);
  assert.match(await source("../../screenshot/src/client/CaptureEditor.js"), /textInput\.style, \{ left: `\$\{p\.x \* scale\}px`/u);
});
