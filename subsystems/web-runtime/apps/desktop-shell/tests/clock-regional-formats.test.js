// The panel clock writes the date in the regional formats (locale.formats):
// "16 Dec" for English in India or Britain, "Dec 16" for the United States.
import test from "node:test";
import assert from "node:assert/strict";
import { ClockApplet } from "../src/client/components/applets/ClockApplet.js";

function clockElement(systemFormats) {
  const clock = Object.create(ClockApplet.prototype);
  clock.panel = { systemUse24h: true, systemTimezone: "UTC", systemFormats };
  clock.panelContext = { orientation: "horizontal" };
  clock.timeEl = { textContent: "" };
  clock.element = { style: {} };
  const RealDate = Date;
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.UTC(2026, 11, 16, 12, 5)])); } };
  try { clock.updateClock(); } finally { globalThis.Date = RealDate; }
  return clock.timeEl;
}
const clockText = (systemFormats) => clockElement(systemFormats).textContent;

test("the date follows the formats; unset it is the language's own", () => {
  assert.match(clockText("en-IN"), /^16 Dec /u);
  assert.match(clockText("en-GB"), /^16 Dec /u);
  assert.match(clockText("en-US"), /^Dec 16 /u);
  assert.match(clockText(undefined), /16/u);
});

test("the date keeps its own direction on a desktop that reads from the right: 24 Dec 20:53, not Dec 20:53 24", () => {
  assert.equal(clockElement("en-IN").dir, "auto");
});
