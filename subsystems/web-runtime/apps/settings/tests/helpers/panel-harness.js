// What a page has and the test program does not.
globalThis.sessionStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

// A forgiving stand-in for a panel's container. Every selector gets one element that
// records its listeners, so a test can press a panel's own controls and see what the panel does.
export function fakeElement(selector = "") {
  const listeners = {};
  const el = {
    selector, listeners, style: {}, value: "", checked: false, disabled: false, textContent: "", innerHTML: "", hidden: false,
    dataset: new Proxy({}, { get: (target, key) => (key in target ? target[key] : "v"), set: (target, key, value) => { target[key] = value; return true; } }),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    className: "",
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener() {}, setAttribute() {}, getAttribute: () => null, removeAttribute() {}, appendChild() {}, append() {}, remove() {},
    insertAdjacentHTML() {}, focus() {}, scrollIntoView() {}, closest: () => null, matches: () => false,
    async fire(type, event = {}) {
      const run = [...(listeners[type] || []), ...(type === "click" && el.onclick ? [el.onclick] : [])];
      for (const fn of run) await fn({ type, target: el, key: "Enter", preventDefault() {}, stopPropagation() {}, ...event });
    },
  };
  return el;
}

export function fakeContainer() {
  const elements = new Map();
  const get = (selector) => {
    if (!elements.has(selector)) {
      const el = fakeElement(selector);
      // Inside an element, a selector finds the same one element the container would.
      Object.assign(el, { querySelector: get, querySelectorAll: (inner) => [get(inner)] });
      elements.set(selector, el);
    }
    return elements.get(selector);
  };
  const container = { elements, innerHTML: "", style: {}, isConnected: true, addEventListener() {}, querySelector: get, querySelectorAll: (selector) => [get(selector)] };
  // The frame gives each opening of a page its own element; here it is always this one.
  Object.assign(container, { cloneNode: () => container, replaceWith() {} });
  Object.assign(container, { appendChild() {}, append() {}, remove() {}, closest: () => null, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } });
  return container;
}

/** A shell that counts `changed()` calls (a control that is not a form field saves through it). */
export function countingShell(extra = {}) {
  const shell = {
    changes: 0, settings: {}, statuses: [],
    changed() { this.changes += 1; return true; },
    t: (key) => key, escapeHtml: (value) => String(value ?? ""), showStatus(text, type) { this.statuses.push({ text, type }); },
    rpc: async () => ({}), log: { warn() {}, info() {}, error() {}, debug() {} },
    appClient: { appearance: { apply() {} } },
    ...extra,
  };
  return shell;
}
