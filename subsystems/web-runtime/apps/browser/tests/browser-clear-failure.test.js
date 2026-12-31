import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";
import { ClearDataPanel } from "../src/client/components/panels/ClearDataPanel.js";

const FAILED = /could not be deleted/;
const nodes = node => [node, ...(node.children || []).flatMap(nodes)];

/** Presses "Delete data" in an open panel whose surface answers `update`. */
async function clear(component, owner, { ack, update = { success: true } }) {
  const updates = [], closes = [], alerts = [];
  let interact;
  component._openBrowserPanel = async (kind, options) => { interact = options.onInteraction; };
  component.bus.clearBrowsingData = ack;
  owner.AppMageDialog = { request: async request => { alerts.push(request); } };
  await component._openClearDataPanel();
  const handle = { update: async patch => { updates.push(patch.props); return update; }, close: async reason => { closes.push(reason); } };
  await interact({ action: "clear", payload: { timeRange: "day", types: ["cookies", "cache"] } }, handle);
  await new Promise(resolve => setTimeout(resolve, 550));
  return { updates, closes, alerts };
}

test("a failed or unanswered deletion is said and never shown as done", () => withBrowser(async ({ component, owner }) => {
  for (const ack of [async () => ({ ok: false, error: { code: "REMOVE_FAILED" } }), async () => ({ ok: false, error: { code: "BROWSER_TIMEOUT" } }), async () => { throw new Error("gone"); }]) {
    const { updates, closes, alerts } = await clear(component, owner, { ack });
    assert.deepEqual(updates, [{ kind: "clear-data", failed: { timeRange: "day", types: ["cookies", "cache"] } }]);
    assert.deepEqual([closes, alerts], [[], []], "the panel stays with the message");
  }
  const { updates, closes } = await clear(component, owner, { ack: async () => ({ ok: true }) });
  assert.deepEqual([updates, closes], [[{ kind: "clear-data", done: true }], ["clear-done"]]);
}));

test("when the panel was closed meanwhile the failure is still said", () => withBrowser(async ({ component, owner }) => {
  const { alerts } = await clear(component, owner, { ack: async () => ({ ok: false }), update: { success: false, stale: true } });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, FAILED);
}));

test("the panel shows the failure with the same choices, and deletes nothing when nothing is chosen", () => {
  const container = new ElementFixture();
  const host = {
    container, t: text => text, interact() {}, finish() {}, _renderProps() {}, _place() {},
    el: (tag, className = "", text = "") => Object.assign(new ElementFixture(tag), { className, textContent: text }),
    button: (className, text, onClick) => { const node = Object.assign(new ElementFixture("button"), { className, textContent: text }); node.addEventListener("click", onClick); return node; }
  };
  const panel = new ClearDataPanel(host);
  panel.clearing = true;
  const props = { kind: "clear-data", failed: { timeRange: "day", types: ["cookies"] } };
  panel.resetTransientState(props);
  panel.render(props);
  const all = nodes(container);
  assert.match(all.find(node => node.getAttribute?.("role") === "alert").textContent, FAILED);
  assert.equal(all.find(node => node.tagName === "OPTION" && node.selected).value, "day");
  const boxes = all.filter(node => node.type === "checkbox");
  assert.deepEqual(boxes.map(box => box.checked), [false, true, false, false]);
  const remove = all.find(node => node.textContent === "Delete data");
  assert.equal(remove.disabled, false);
  boxes[1].checked = false;
  for (const listener of boxes[1].listeners.get("change")) listener();
  assert.equal(remove.disabled, true);
});
