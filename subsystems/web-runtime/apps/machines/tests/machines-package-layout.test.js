import test from "node:test";
import assert from "node:assert/strict";
import layout from "../src/client/machines-layout.js";

test("LayoutEngine's first element owns both the app mount and its private stylesheet", () => {
  const template = layout.layers.base.template.trim();
  // LayoutEngine intentionally adopts firstElementChild, not multiple siblings.
  assert.match(template, /^<main id="machines-app-host"[^>]*><link /u);
  assert.match(template, /assets\/machines\.css/u);
  assert.match(template, /<\/main>$/u);
  assert.ok(layout.layers.base.components.every(component => component.container === "machines-app-host"));
});
