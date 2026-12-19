import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The dot under the app in front was too close to the other running apps' dots
// (the same 4 px dot, a little bigger and accent-coloured). The front app now gets an accent pill, the
// others a small neutral dot (or a short neutral bar), in every theme and orientation.

const assets = new URL("../../system-ui-server/src/client/assets/", import.meta.url);
const themes = await readFile(new URL("themes.css", assets), "utf8");
const ux = await readFile(new URL("theme-ux.css", assets), "utf8");

/** The declarations of the rule whose selector list is exactly `selector`. */
function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
  const match = css.match(new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, "u"));
  assert.ok(match, `rule ${selector}`);
  return match[1];
}

function px(declarations, property) {
  const match = declarations.match(new RegExp(`(?:^|[;\\s])${property}:\\s*(\\d+(?:\\.\\d+)?)px`, "u"));
  assert.ok(match, `${property} in ${declarations}`);
  return Number(match[1]);
}

test("the front app's mark is an accent pill, the others small neutral dots", () => {
  const dot = rule(themes, ".dock-dot");
  const active = rule(themes, ".active-win .dock-dot");
  const single = rule(themes, ".active-win .dock-dot:only-child");
  assert.equal(px(dot, "inline-size"), px(dot, "block-size"), "a background app shows a round dot");
  assert.match(dot, /background-color:\s*color-mix\(in srgb, var\(--os-text-primary/u, "neutral: the panel's text colour");
  assert.match(active, /background-color:\s*var\(--os-accent/u, "front app: the theme's accent");
  assert.ok(px(active, "inline-size") >= 2 * px(dot, "inline-size"), "several windows: each front mark is a pill");
  assert.ok(px(single, "inline-size") >= 4 * px(dot, "inline-size"), "one window: a long pill");
  assert.doesNotMatch(active, /transform:\s*scale/u, "told apart by shape, not by a slight zoom");
  // Side docks stack the marks: the pill grows along the stack.
  const side = rule(themes, '.os-dock[data-orientation="vertical"] .active-win .dock-dot:only-child');
  assert.ok(px(side, "block-size") >= 4 * px(dot, "block-size"));
  // A short transition on the motion tokens, which Reduce Motion sets to zero.
  assert.match(dot, /transition:[^;]*inline-size var\(--os-motion-duration-base\)/u);
});

test("bar-style docks (Slate, Synthwave): a long accent bar in front, short bars behind", () => {
  const bar = ':root[data-dock-indicator="bar"] .os-dock .dock-dots-container .dock-dot:only-child';
  const front = ':root[data-dock-indicator="bar"] .os-dock .active-win .dock-dots-container .dock-dot:only-child';
  assert.ok(px(rule(ux, front), "inline-size") >= 2 * px(rule(ux, bar), "inline-size"), "front bar at least twice as long");
  const several = rule(ux, ':root[data-dock-indicator="bar"] .os-dock .dock-dots-container .dock-dot');
  const severalFront = rule(ux, ':root[data-dock-indicator="bar"] .os-dock .active-win .dock-dots-container .dock-dot');
  assert.ok(px(severalFront, "inline-size") > px(several, "inline-size"));
  const sideFront = rule(ux, ':root[data-dock-indicator="bar"] .os-dock[data-orientation="vertical"] .active-win .dock-dots-container .dock-dot:only-child');
  assert.ok(px(sideFront, "block-size") >= 2 * px(rule(ux, ':root[data-dock-indicator="bar"] .os-dock[data-orientation="vertical"] .dock-dots-container .dock-dot:only-child'), "block-size"));
});
