// The meter's text matches its bar: tokens used against the point where earlier
// messages are summarized (compactAtTokens), with the model's whole window in the tooltip.
// The old text showed "3.8k / 1M" (the model's window) while the bar filled against 200k.
import { test, expect } from "bun:test";
import { AgentModelBar } from "../src/client/components/AgentModelBar.js";

function fakeBar(usage) {
  const text = { textContent: "" };
  const fill = { style: {} };
  const meter = {
    hidden: false, dataset: {}, title: "", attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    querySelector: (sel) => (sel === ".aga-context-text" ? text : fill),
  };
  const fmt = (k, vars = {}) => k.replace(/\{\{(\w+)\}\}/g, (_, n) => vars[n]);
  return { bar: { meter, compactButton: { hidden: false }, usage, host: { t: fmt } }, text, fill, meter };
}

test("the meter shows used tokens against the compaction point, the window in the tooltip", () => {
  const { bar, text, fill, meter } = fakeBar({ usedTokens: 45000, estimated: false, contextWindow: 1048576, compactAtTokens: 200000, messageCount: 40 });
  AgentModelBar.prototype._renderMeter.call(bar);
  expect(text.textContent).toBe("45k / 200k");
  expect(fill.style.inlineSize).toBe("23%");
  expect(meter.title).toContain("200k");
  expect(meter.title).toContain("1M");
});

test("without a compaction point the window is the limit", () => {
  const { bar, text } = fakeBar({ usedTokens: 3000, estimated: true, contextWindow: 128000, compactAtTokens: null, messageCount: 3 });
  AgentModelBar.prototype._renderMeter.call(bar);
  expect(text.textContent).toBe("~3k / 128k");
});
