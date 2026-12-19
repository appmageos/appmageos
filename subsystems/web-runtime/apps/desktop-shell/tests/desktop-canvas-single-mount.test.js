import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";

// A tiny host/element model: an element is "connected" while a host holds it.
function fakeHost() {
  const host = { children: [] };
  host.appendChild = node => { node.parentNode?.removeChild?.(node); host.children.push(node); node.parentNode = host; return node; };
  host.removeChild = node => { host.children = host.children.filter(child => child !== node); node.parentNode = null; };
  host.replaceChildren = (...nodes) => { for (const old of host.children) old.parentNode = null; host.children = []; nodes.forEach(host.appendChild); };
  return host;
}
function fakeElement(label) {
  return { label, parentNode: null, get isConnected() { return Boolean(this.parentNode); }, remove() { this.parentNode?.removeChild(this); } };
}

test("a redraw asked for before the first render is mounted never leaves two canvases in the host", async () => {
  const host = fakeHost();
  const previousDocument = globalThis.document;
  globalThis.document = { querySelector: selector => (selector === "#os-desktop-canvas-host" ? host : null) };
  try {
    const canvas = Object.create(OsDesktopCanvas.prototype);
    let renders = 0;
    Object.assign(canvas, { timers: [], _componentDisposed: false, releaseNoteWidgets: async () => {} });
    canvas.render = async () => { renders += 1; canvas.element = fakeElement(`render-${renders}`); return canvas.element; };

    // The first render finishes, but the component manager has not put it in the page yet.
    const first = await canvas.render();
    // ~/Desktop changes (the live installer shortcut) and asks for a redraw before the mount.
    const pending = canvas.rerender();
    await new Promise(resolve => setTimeout(resolve, 30));
    host.appendChild(first); // the component manager mounts the first render
    await pending;

    assert.equal(host.children.length, 1, "the host must hold exactly one canvas");
    assert.equal(host.children[0], canvas.element, "the canvas on screen is the newest render");

    // A later redraw replaces it in place, still one canvas.
    await canvas.rerender();
    assert.equal(host.children.length, 1);
    assert.equal(host.children[0], canvas.element);
  } finally {
    globalThis.document = previousDocument;
  }
});
