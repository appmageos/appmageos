// The History panel (B-TAB-11): every visit, under its day, searched as a whole; clearing asks first.
import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";
import { HistoryPanel } from "../src/client/components/panels/HistoryPanel.js";

const DAY = 86_400_000;
const all = node => [node, ...(node.children || []).flatMap(all)];
const visible = node => node.hidden ? [] : [node, ...(node.children || []).flatMap(visible)];
const texts = node => visible(node).map(n => n.textContent).filter(Boolean);
const press = (root, label) => { const button = visible(root).find(n => n.label === label); assert.ok(button, `no button ${label}`); button.press(); };

/** The panel and the app's own answers to it, wired as the shared overlay does. */
async function panel(count, run) {
  await withBrowser(async ({ component, owner }) => {
    const now = Date.now();
    component.historyStore._save(Array.from({ length: count }, (_, i) => ({ url: `https://site${i}.test/`, title: `Page ${i}`, favicon: "data:,x", lastVisitTime: now - i * DAY })));
    let answer, props;
    component._openBrowserPanel = (kind, options) => { answer = options.onInteraction; props = options.props; };
    component._openHistoryPanel();
    const container = new ElementFixture();
    const el = (tag, className = "", text = "") => { const node = new ElementFixture(tag); node.textContent = text?.name ?? text; return node; };
    const host = { container, el, t: key => key, finish() {}, sent: [],
      button: (className, label, action) => Object.assign(el("button", className, label), { label, press: action }),
      interact(action, payload = {}) { host.sent.push(action); answer({ action, payload }, { update: async ({ props: next }) => { host.last = next; view.resetTransientState(next, 1); view.update?.(next) || (container.replaceChildren(), view.render(next)); } }); } };
    const view = new HistoryPanel(host);
    // The overlay calls it when the panel opens and before each answer (OsBrowserTransientPanel.activate), each time with the number of this opening.
    view.resetTransientState({}, 1);
    view.render(props);
    await run({ host, view, container, props, component, input: () => all(container).find(n => n.tagName === "INPUT"), type: async text => {
      const input = all(container).find(n => n.tagName === "INPUT"); input.value = text;
      for (const listener of input.listeners.get("input")) listener({}); await new Promise(resolve => setTimeout(resolve, 150));
    } });
  });
}

test("a visit of last month says its day", () => panel(40, ({ container }) => {
  const shown = texts(container);
  assert.ok(shown.includes("Today") && shown.includes("Yesterday"), String(shown.slice(0, 12)));
  const date = new Date(Date.now() - 35 * DAY);
  assert.ok(shown.some(text => text.includes(String(date.getFullYear())) && text.includes(String(date.getDate()))), "no date for an old visit");
}));

test("search finds a visit beyond the first 200, and the search box stays the same one", () => panel(900, async ({ container, input, type }) => {
  const box = input();
  await type("page 777");
  assert.ok(texts(container).includes("Page 777"));
  assert.equal(input(), box, "a new search box would lose the focus while typing");
}));

test("Show more brings the next visits", () => panel(450, ({ container }) => {
  assert.equal(texts(container).includes("Page 300"), false);
  press(container, "Show more");
  assert.ok(texts(container).includes("Page 300"));
  press(container, "Show more");
  assert.ok(texts(container).includes("Page 449"));
  assert.equal(texts(container).includes("Show more"), false);
}));

test("opened again, nothing of the last search is left", () => panel(3, async ({ view, type }) => {
  await type("page 1");
  view.resetTransientState({}, 2);
  assert.deepEqual([view.text, view.limit, view.asking], ["", 200, false]);
}));

test("Clear all asks first, and Cancel keeps the history", () => panel(3, async ({ container, component, host }) => {
  press(container, "Clear all");
  assert.equal(component.historyStore.get().length, 3, "deleted without a question");
  press(container, "Cancel");
  assert.deepEqual([component.historyStore.get().length, host.sent], [3, []]);
  press(container, "Clear all");
  component.bus.clearBrowsingData = async () => ({ ok: true });
  press(container, "Delete history");
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(component.historyStore.get().length, 0);
  assert.ok(texts(container).includes("No browsing history yet."));
}));

test("the icons stay out of what is sent to the panel", () => panel(3, ({ props }) => assert.equal(JSON.stringify(props).includes("data:"), false)));
