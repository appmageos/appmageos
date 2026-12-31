// Pictures and videos show a small preview in every view (docs/usage.md "Previews"; rules: specs/picture-previews.md).
import test from "node:test";
import assert from "node:assert/strict";
import { Element } from "../../draw/tests/helpers/draw-screen.js";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import { filesComponent } from "./helpers/files-component-fixture.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
class Node extends Element { replaceChildren(...nodes) { this.children = nodes; } }
const item = (name, more = {}) => ({ name, path: `/p/${name}`, isDir: false, isSymlink: false, size: 5, mtime: "2026-12-01T00:00:00Z", ...more });
const ITEMS = [item("a.jpg"), item("b.mp4"), item("notes.txt"), item("trip.png", { isDir: true }), item("link.png", { isSymlink: true })];

function browser(viewMode, items = ITEMS) {
  const saved = { observer: globalThis.IntersectionObserver, document: globalThis.document }, asked = [], seen = [];
  globalThis.IntersectionObserver = class { constructor(tell) { this.tell = tell; } observe(node) { seen.push(node); this.tell([{ target: node, isIntersecting: true }]); } unobserve() {} disconnect() {} };
  globalThis.document = { createElement: (tag) => Object.assign(new Node(tag), { decode: async () => {} }) };
  const view = Object.create(FileBrowser.prototype);
  Object.assign(view, {
    items: [...items], viewMode, sortBy: "name", sortOrder: "asc", container: new Node("div"), selectedItems: new Set(), t: (text) => text, app: { refreshMenu() {} },
    el: (tag, className = "", text = "") => Object.assign(new Node(tag), { className, textContent: text }),
    rpc: async (method, input) => { asked.push([method, input.filePath]); return { picture: `data:${input.filePath}` }; },
    renderFocus() {}, updateSelections() {}, isPathSynced: () => false,
  });
  return { view, asked, seen, close() { view._previews?.destroy(); Object.assign(globalThis, { IntersectionObserver: saved.observer, document: saved.document }); } };
}

for (const viewMode of ["icon", "grid", "tree"]) {
  test(`the ${viewMode} view shows previews of pictures and videos, and icons for everything else`, async () => {
    const { view, asked, seen, close } = browser(viewMode);
    try {
      view.render(); await wait(100);
      assert.deepEqual(asked.map(([method, file]) => `${method} ${file}`).sort(), ["/p/a.jpg", "/p/b.mp4", "/p/link.png"].map((file) => `ThumbnailRpc.get ${file}`));
      for (const holder of seen) {
        assert.equal(holder.dataset.preview, "true");
        assert.ok(holder.children.some(({ tagName, src }) => tagName === "IMG" && src.startsWith("data:")));
        assert.ok(holder.children.some(({ tagName }) => tagName === "I"), "the icon stays below it");
      }
      // Drawn again (sorting, a refresh): nothing is asked again.
      view.render(); await wait(100);
      assert.equal(asked.length, 3);
    } finally { close(); }
  });
}

test("a file that keeps changing is listed again after its last change, and its preview is asked for anew", async () => {
  const app = filesComponent(), forgotten = [], handlers = new Map(); let listed = 0;
  try {
    Object.assign(app, { appClient: { rpcClient: { socket: { on: (name, fn) => handlers.set(name, fn), off() {} } } }, browser: { previews: { forget: (file) => forgotten.push(file) } }, currentPath: "/p", searchModel: {}, refreshWorkspace: async () => { listed += 1; } });
    OsFileManagerApp.prototype.setupSocketListeners.call(app);
    const change = () => handlers.get("directory-changed")({ directoryPath: "/p", event: "change", itemPath: "/p/a.jpg" });
    change(); change(); change();
    assert.deepEqual([listed, forgotten.length], [1, 3]);
    await wait(2100);
    assert.equal(listed, 2);
  } finally { app.browser = null; app.searchModel = null; try { app.destroy(); } catch { /* parts the test left out */ } }
});
