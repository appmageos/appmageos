// The running-step strip -- shown for a step running over 2 s, with Interrupt now
// only when the step can be cut off; cleared when the step ends.
import test from "node:test";
import assert from "node:assert/strict";

class El {
  constructor() { this.hidden = false; this.textContent = ""; this.listeners = {}; this.children = []; this.disabled = false; }
  setAttribute() {}
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelector(sel) { return (this._q ||= {})[sel] ||= new El(); }
  appendChild(child) { this.children.push(child); }
  insertBefore(child) { this.children.unshift(child); }
  remove() {}
  set innerHTML(_) {}
}
globalThis.document = { createElement: () => new El() };

const { AgentRunningStep } = await import("../src/client/components/AgentRunningStep.js");
const host = { t: (key, vars = {}) => key.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k]), log: { warn() {} } };

test("an interruptible step offers Interrupt now; a step that changes something says it finishes first", async (t) => {
  let interrupted = 0;
  const strip = new AgentRunningStep(host, { onInterrupt: () => { interrupted += 1; } });
  strip.mount(new El());
  t.after(() => strip.destroy());
  strip.onActivity({ phase: "started", callId: "c1", description: "Run: find /usr", interruptible: true });
  assert.equal(strip.el.hidden, true, "not shown for the first 2 s");
  strip.step.startedAt -= 5000;
  strip._tick();
  assert.equal(strip.el.hidden, false);
  assert.match(strip.textEl.textContent, /Run: find \/usr · 5 s · a message now applies after this step/u);
  assert.equal(strip.button.hidden, false);
  strip.button.listeners.click[0]();
  assert.equal(interrupted, 1);

  strip.onActivity({ phase: "started", callId: "c2", description: "Write report.md", interruptible: false });
  strip.step.startedAt -= 3000;
  strip._tick();
  assert.equal(strip.button.hidden, true);
  assert.match(strip.textEl.textContent, /finishes before stopping/u);
  strip.onActivity({ phase: "finished", callId: "c2" });
  assert.equal(strip.el.hidden, true);
});
