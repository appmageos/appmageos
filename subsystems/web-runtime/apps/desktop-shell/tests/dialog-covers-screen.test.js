// A question of the system dims the whole screen and stands in its middle: the size limit is for cards, not for that layer.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsUnifiedDialog } from "../src/client/components/overlays/OsUnifiedDialog.js";
import { OsResourcePicker } from "../../system-ui-server/src/client/components/OsResourcePicker.js";

test("no size limit of the overlay applies to the dialog's dimmed layer", () => {
  assert.match(OsUnifiedDialog.styles, /\.oud \{\s*position: absolute;\s*inset: 0;/u);
  const limits = [...OsSystemOverlay.styles.matchAll(/([^{}]*)\{[^{}]*max-width: (?:min\()?90vw[^{}]*\}/gu)].flatMap(([, selectors]) => selectors.split(",")).filter((selector) => /container-(dialog|keyring-prompt)/u.test(selector));
  assert.ok(limits.length);
  for (const selector of limits) assert.match(selector, /:not\(\.oud\)/u, selector.trim());
});

test("nor to the layer of the window for choosing a file", () => {
  assert.match(OsResourcePicker.styles, /\.orp\{position:absolute;inset:0;/u);
  const rules = [...OsSystemOverlay.styles.matchAll(/([^{}]*)\{[^{}]*max-width: (?:min\()?90vw[^{}]*\}/gu)].flatMap(([, selectors]) => selectors.split(",")).filter((selector) => /container-resource-picker/u.test(selector));
  for (const selector of rules) assert.match(selector, /:not\(\.orp\)/u, selector.trim());
});
