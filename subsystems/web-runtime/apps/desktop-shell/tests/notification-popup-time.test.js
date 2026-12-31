// Spec: project/docs/user/desktop/notifications.md. A pop-up stays as long as its program asks, and long enough to answer.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

function popup(notification) {
  const overlay = Object.create(OsSystemOverlay.prototype), names = new Set();
  const part = () => ({ addEventListener() {}, dataset: {} });
  const toast = { classList: { add: name => names.add(name), contains: name => names.has(name) }, addEventListener() {}, querySelector: selector => selector.startsWith("[") ? null : part(), querySelectorAll: () => [], remove() {} };
  Object.assign(overlay, { notificationToastHost: { appendChild() {} }, el: () => toast, t: key => key, _overlayTimers: new Set(), _animateOverlay() {} });
  overlay.showNotificationToast({ focus: {}, title: "Laundry is ready", ...notification });
  return { gone: () => names.has("dismissing"), closable: () => toast.innerHTML.includes("data-notification-close") };
}
const BUTTON = [{ id: "yes", label: "Yes" }];

/** Seconds each stays on screen, looked at every second for ten minutes. */
function seconds(t, notifications) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const shown = notifications.map(popup), stay = shown.map(() => Infinity);
  for (let second = 1; second <= 600; second++) {
    t.mock.timers.tick(1000);
    shown.forEach((one, index) => { if (one.gone() && stay[index] === Infinity) stay[index] = second; });
  }
  return { stay, closable: shown.map(one => one.closable()) };
}

test("a pop-up stays as long as its program asks, at most two minutes, and can then be closed", t => {
  const { stay, closable } = seconds(t, [{ popupMs: 60_000, actions: BUTTON }, { popupMs: 3000 }, { popupMs: 3_600_000 }, { popupMs: 0 }]);
  assert.deepEqual(stay, [60, 3, 120, Infinity]);
  assert.deepEqual(closable, [true, false, true, true]);
});

test("without a wish of its program, one with buttons stays longer than one that is only read", t => {
  const { stay } = seconds(t, [{ actions: BUTTON }, {}, { actions: [{ id: "default", label: "Open" }] }, { replyTarget: { rpc: "x" } }, { category: "calendar-reminder", actions: BUTTON }, { urgency: "critical" }]);
  assert.deepEqual(stay, [10, 6, 6, 10, 60, Infinity]);
});
