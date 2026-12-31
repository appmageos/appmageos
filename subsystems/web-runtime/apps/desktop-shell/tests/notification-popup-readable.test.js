// Spec: project/docs/user/desktop/notifications.md. A pop-up is readable over any window, in every theme, light and dark, and
// waits while the pointer is on it. The colours are worked out from the component's own style rules and the theme files.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { contrastRatio, onAccentColor, parseColor } from "../../system-ui-server/src/client/appearance/IconContrast.js";
import { allThemeManifests } from "../../system-ui-server/tests/helpers/theme-manifests.js";

const css = OsSystemOverlay.styles;
/** The last value of a property in the rule with exactly this selector. */
function rule(selector, property) {
  const values = [];
  for (const [, names, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (names.split("}").at(-1).trim() !== selector) continue;
    for (const line of body.split(";")) { const at = line.indexOf(":"); if (line.slice(0, at).trim() === property) values.push(line.slice(at + 1).trim()); }
  }
  return values.at(-1);
}
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
/** The colours of a background, topmost first: plain tokens, tokens made opaque, and tokens mixed toward transparent. */
const layers = (value, token) => [...value.matchAll(/(rgb\(from )?var\((--[\w-]+)[^()]*(?:\([^()]*\)[^()]*)*\)(?:\s+(\d+)%\s*,\s*transparent)?/gu)].map(([, opaque, name, percent]) => {
  const color = [...token(name)];
  if (opaque) color[3] = 1;
  if (percent) color[3] *= Number(percent) / 100;
  return color;
});

for (const popup of [".os-notification-toast", ".os-transient-status", ".os-notification-close-all"]) test(`${popup} is readable over a white and a black window in every theme`, () => {
  const texts = popup !== ".os-notification-toast" ? [popup] : [popup, ".os-notification-toast-app", ".os-notification-toast p"];
  const faint = [];
  for (const { id, theme } of allThemeManifests()) for (const mode of ["light", "dark"]) {
    const token = (name) => parseColor(theme.tokens[mode][name] ?? theme.tokens[mode][{ "--bs-body-bg": "--os-surface-0", "--bs-secondary-bg": "--os-surface-1" }[name]]);
    for (const behind of [[255, 255, 255, 1], [0, 0, 0, 1]]) {
      const surface = layers(rule(popup, "background"), token).reduceRight((under, layer) => over(layer, under), behind);
      for (const text of texts) {
        const color = [...token((rule(text, "color") || rule(popup, "color")).match(/--[\w-]+/u)[0])];
        color[3] *= Number(rule(text, "opacity") ?? 1) || 1; // the pop-up itself fades in from 0
        const ratio = contrastRatio(over(color, surface), surface);
        if (ratio < 4.5) faint.push(`${id} ${mode} ${text}: ${ratio.toFixed(1)}`);
      }
    }
  }
  assert.deepEqual(faint, []);
});

test("a pop-up's buttons use the text colour made for the accent", () => {
  assert.equal(rule(".os-notification-toast-actions button", "color"), "var(--os-on-accent)");
  assert.ok(contrastRatio(parseColor(onAccentColor("#88c0d0")), parseColor("#88c0d0")) >= 4.5);
});

function popup(notification) {
  const overlay = Object.create(OsSystemOverlay.prototype), listeners = {}, names = new Set();
  const part = () => ({ addEventListener() {}, dataset: {} });
  const toast = { classList: { add: (name) => names.add(name), contains: (name) => names.has(name) }, addEventListener: (type, run) => { listeners[type] = run; }, querySelector: (selector) => (selector === "[data-notification-close]" && toast.innerHTML.includes("data-notification-close") ? { addEventListener: (_type, run) => { listeners.close = run; } } : selector.startsWith("[") ? null : part()), querySelectorAll: () => [], remove() {} };
  Object.assign(overlay, { notificationToastHost: { appendChild() {} }, el: () => toast, t: (key) => key, _overlayTimers: new Set(), _animateOverlay() {} });
  overlay.showNotificationToast({ focus: {}, title: "Laundry is ready", ...notification });
  return { overlay, gone: () => names.has("dismissing"), stays: () => names.has("stays"), point: (type) => listeners[type]?.({ stopPropagation() {} }) };
}

test("the time of a pop-up stands still while the pointer is on it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const plain = popup({}), reminder = popup({ category: "calendar-reminder" }), read = popup({});
  t.mock.timers.tick(5000);
  read.point("pointerenter");
  t.mock.timers.tick(1000);
  assert.deepEqual([plain.gone(), read.gone()], [true, false]);
  t.mock.timers.tick(53_000);
  assert.deepEqual([reminder.gone(), read.gone()], [false, false]);
  read.point("pointerleave");
  t.mock.timers.tick(1999);
  assert.equal(read.gone(), false, "leaving it does not take it away at once");
  t.mock.timers.tick(1);
  assert.deepEqual([reminder.gone(), read.gone()], [true, true]);
});

test("a critical pop-up stays until it is closed, acted on or withdrawn", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const make = () => popup({ id: "battery-low", urgency: "critical", title: "Battery critically low" });
  const [closed, opened, withdrawn, together] = [make(), make(), make(), make()];
  opened.overlay.rpc = async () => ({});
  for (const one of [closed, opened, withdrawn, together]) { one.point("pointerenter"); one.point("pointerleave"); }
  t.mock.timers.tick(24 * 3600_000);
  assert.deepEqual([closed.gone(), opened.gone(), withdrawn.gone(), together.gone()], [false, false, false, false]);
  closed.point("close"); opened.point("click"); withdrawn.overlay.dismissNotificationToast("battery-low"); together.overlay.dismissAllNotificationToasts();
  assert.deepEqual([closed.gone(), opened.gone(), withdrawn.gone(), together.gone()], [true, true, true, true]);
  assert.equal(popup({}).stays(), false);
});

test("pop-ups that don't fit scroll with the newest in sight, and two that stay can be closed together", () => {
  const overlay = Object.create(OsSystemOverlay.prototype), names = new Set();
  const host = { classList: { toggle: (name, on) => (on ? names.add(name) : names.delete(name)) }, clientHeight: 600, scrollHeight: 400, scrollTop: 0, hovered: false, matches: () => host.hovered, lastElementChild: "a", staying: 1, querySelectorAll: () => ({ length: host.staying }) };
  Object.assign(overlay, { notificationToastHost: host, closeAllToasts: { hidden: false } });
  const fit = (change) => { Object.assign(host, change); overlay._fitToasts(); return [names.has("scrolls"), host.scrollTop, overlay.closeAllToasts.hidden]; };
  assert.deepEqual(fit({}).filter((_, i) => i !== 1), [false, true]);
  assert.deepEqual(fit({ scrollHeight: 900, lastElementChild: "b", staying: 2 }), [true, 900, false]);
  assert.deepEqual(fit({ scrollHeight: 1200, scrollTop: 100, lastElementChild: "c", hovered: true }), [true, 100, false], "nothing moves away under the pointer");
  assert.equal(rule(".os-notification-toast-host", "max-block-size"), "60vh");
  assert.equal(rule(".os-notification-toast-host.scrolls", "overflow-y"), "auto");
});
