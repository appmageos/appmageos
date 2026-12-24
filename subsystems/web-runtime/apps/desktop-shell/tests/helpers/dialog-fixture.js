import { OsUnifiedDialog } from "../../src/client/components/overlays/OsUnifiedDialog.js";

/** Just enough DOM for activate(): elements with attributes, children, dataset, listeners. */
class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {}; this.className = ""; this.textContent = ""; this.classList = { add: c => { this.className += ` ${c}`; }, toggle() {} }; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(event, handler) { (this.listeners[event] ||= []).push(handler); }
  removeEventListener() {}
  set innerHTML(value) { this.children = [...String(value).matchAll(/<(\w+)/g)].map(m => new FakeNode(m[1])); }
  querySelector(selector) { return this.all().find(node => matches(node, selector)) || null; }
  querySelectorAll(selector) { return this.all().filter(node => matches(node, selector)); }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  focus() { globalThis.document.activeElement = this; }
  click() { this.onclick?.(); }
}
function matches(node, selector) {
  return selector.split(",").map(s => s.trim()).some(one => {
    const action = one.match(/^\[data-action="([^"]+)"\]$/);
    if (action) return node.dataset.action === action[1];
    if (one.startsWith("button")) return node.tag === "button" && !(one.includes(":not(:disabled)") && node.disabled);
    return node.tag === one;
  });
}

export function dialog(t, props) {
  const old = globalThis.document;
  globalThis.document = { activeElement: null, createElement: tag => new FakeNode(tag) };
  t.after(() => { globalThis.document = old; });
  const view = Object.create(OsUnifiedDialog.prototype);
  const finished = [];
  view.t = s => s;
  view.rpc = async (method, params) => { finished.push({ method, action: params.action, payload: params.payload }); };
  view.element = new FakeNode("section");
  view.activate({ requestId: "r1", generation: 1, props });
  const buttons = view.element.all().filter(node => node.tag === "button");
  const card = view.element.all().find(node => node.className === "oud-card");
  const key = (k, onTaken = () => {}) => card.listeners.keydown.forEach(handler => handler({ key: k, preventDefault: onTaken, stopPropagation() {} }));
  return { view, finished, buttons, key, byAction: a => buttons.find(b => b.dataset.action === a) };
}
