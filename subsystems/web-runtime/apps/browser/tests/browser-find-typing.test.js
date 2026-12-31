import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture, withBrowser } from "./helpers/browser-component-fixture.js";
import { OsBrowserTransientPanel } from "../src/client/components/OsBrowserTransientPanel.js";
import { FindPanel } from "../src/client/components/panels/FindPanel.js";

/** Elements with a focus that is lost when the focused one leaves the page, as in a browser. */
function page() {
  const state = { focused: null };
  class Element extends ElementFixture {
    append(...children) { for (const child of children) child.parent = this; super.append(...children); }
    replaceChildren(...children) {
      if (this.contains(state.focused)) state.focused = null;
      this.children = []; this.append(...children);
    }
    contains(node) { return Boolean(node) && (node === this || this.children.some(child => child.contains?.(node))); }
    focus() { state.focused = this; }
    select() { this.selections = (this.selections || 0) + 1; }
    toggleAttribute() {}
    getBoundingClientRect() { return { x: 0, y: 0, width: 300, height: 40 }; }
    fire(type, event = {}) { for (const listener of this.listeners.get(type) || []) listener(event); }
  }
  return { Element, state };
}

test("Find keeps the field, the keyboard and the typed text while results come in", async () => {
  const prior = { requestAnimationFrame: globalThis.requestAnimationFrame, innerWidth: globalThis.innerWidth, innerHeight: globalThis.innerHeight };
  Object.assign(globalThis, { requestAnimationFrame: callback => callback(), innerWidth: 1200, innerHeight: 800 });
  try {
    const { Element, state } = page();
    const style = () => ({ removeProperty() {}, setProperty() {} });
    const queries = [];
    const panel = Object.create(OsBrowserTransientPanel.prototype);
    Object.assign(panel, {
      container: Object.assign(new Element(), { style: style() }), scrim: Object.assign(new Element(), { style: style() }), t: text => text, log: { error(...args) { throw new Error(args.join(" ")); } },
      el(tag, className, text) { const node = new Element(tag); node.className = className; if (text) node.textContent = text; return node; },
      button(className, html, action) { const node = this.el("button", className); node.addEventListener("click", action); return node; },
      interact(action, payload) { queries.push(payload.query); }, finish() {}
    });
    panel._panels = { find: new FindPanel(panel) };
    const activate = (generation, props) => panel.activate({ requestId: "one", generation, props: { kind: "find", ...props } });
    activate(1, { query: "", count: "0 / 0" });
    const field = state.focused;
    assert.equal(field?.tagName, "INPUT");

    let typed = "";
    for (const letter of "tomato") {
      assert.ok(state.focused, `the field still has the keyboard before "${letter}"`);
      state.focused.value = typed += letter;
      state.focused.fire("input");
      // the answer to the letter before arrives late and must not undo this one
      activate(1, { query: typed.slice(0, -1), count: "1 / 8" });
    }
    assert.equal(state.focused, field);
    assert.equal(field.value, "tomato");
    assert.equal(queries.at(-1), "tomato");
    assert.equal(field.selections, 1, "the text is selected when Find opens, never while typing");
    assert.equal(panel.container.children[0].children[1].textContent, "1 / 8");

    panel.deactivate();
    activate(2, { query: "", count: "0 / 0" });
    assert.notEqual(state.focused, field, "a new Find starts with its own field");
    assert.equal(state.focused?.tagName, "INPUT");
  } finally { Object.assign(globalThis, prior); }
});

test("Next moves the shown position on, and the page's answer does not set it back to 1", () => withBrowser(async ({ component }) => {
  const updates = []; let interact;
  component.activeTabId = "tab";
  component.toolbarComponent = {};
  component._openBrowserPanel = async (kind, options) => {
    interact = options.onInteraction;
    component.browserPanel = { kind, handle: { update: async ({ props }) => { updates.push(props.count); }, close() {} } };
  };
  await component._openFindPanel();
  const answer = () => { component.bus.emit("tab:find-result", { tabId: "tab", found: true }); component.bus.emit("tab:find-match-count", { tabId: "tab", total: 8 }); };
  interact({ action: "find", payload: { query: "tomato" } }); answer();
  assert.equal(updates.at(-1), "1 / 8");
  interact({ action: "next", payload: { query: "tomato" } }); answer();
  assert.equal(updates.at(-1), "2 / 8");
  interact({ action: "previous", payload: { query: "tomato" } }); answer();
  assert.equal(updates.at(-1), "1 / 8");
}));
