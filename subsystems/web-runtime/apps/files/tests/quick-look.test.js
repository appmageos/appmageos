// Quick Look — Space in Files, the request any surface sends, and the card's keys.
import test from "node:test";
import assert from "node:assert/strict";
import { FileBrowser } from "../src/client/components/FileBrowser.js";
import { QuickLook } from "../src/client/components/QuickLook.js";
import { quickLookRequest, QUICK_LOOK_MAX } from "../src/client/QuickLookOpen.js";

const items = [
  { path: "/home/u/a.png", name: "a.png", isDir: false, size: 10 },
  { path: "/home/u/b.txt", name: "b.txt", isDir: false, size: 20 },
  { path: "/home/u/Docs", name: "Docs", isDir: true, size: 0 }
];

function browser({ focusedIndex = 1, selected = [] } = {}) {
  const b = Object.create(FileBrowser.prototype);
  const calls = [];
  Object.assign(b, {
    items, focusedIndex, selectedIds: new Set(selected),
    app: { currentTab: { readOnly: false }, handleSelectionChanged() { calls.push(["selection"]); } },
    updateSelections() {}, rpc: async (method, params) => { calls.push([method, params]); return { requestId: "r1" }; },
    _log: { warn() {}, info() {}, debug() {} }
  });
  Object.defineProperty(b, "log", { value: b._log });
  return { b, calls };
}
const key = (k, extra = {}) => ({ key: k, code: k === " " ? "Space" : k, preventDefault() {}, stopPropagation() {}, ...extra });

test("Space in Files opens Quick Look on the focused file with the folder's list", async () => {
  const { b, calls } = browser();
  b.handleKeyDown(key(" "));
  await new Promise(r => setTimeout(r, 0));
  const open = calls.find(c => c[0] === "DesktopWindowRpc.openTransientSurface");
  assert.ok(open, "Space opens Quick Look");
  assert.equal(open[1].component, "quick_look");
  assert.equal(open[1].props.index, 1);
  assert.deepEqual(open[1].props.items.map(i => i.path), items.map(i => i.path));
  assert.equal(open[1].behavior.keyboard, "exclusive");
});

test("Ctrl+Space toggles the selection (the old check never matched KeyboardEvent.key)", () => {
  const { b, calls } = browser();
  b.handleKeyDown(key(" ", { ctrlKey: true }));
  assert.ok(b.selectedIds.has("/home/u/b.txt"));
  assert.deepEqual(calls, [["selection"]]);
});

test("with no focus, Space previews the first selected file", async () => {
  const { b, calls } = browser({ focusedIndex: -1, selected: ["/home/u/Docs"] });
  await b.quickLook();
  assert.equal(calls[0][1].props.index, 2);
});

test("a huge folder sends a window of the list around the chosen file", () => {
  const many = Array.from({ length: 5000 }, (_, i) => ({ path: `/h/${i}.txt`, name: `${i}.txt` }));
  const req = quickLookRequest(many, 4000);
  assert.equal(req.props.items.length, QUICK_LOOK_MAX);
  assert.equal(req.props.items[req.props.index].path, "/h/4000.txt");
  assert.deepEqual(Object.keys(req.props.items[0]).sort(), ["isDir", "isSymlink", "name", "path", "size"], "plain data only");
});

test("Quick Look takes absolute paths only and names files from their path", () => {
  const list = QuickLook.normalizeItems([{ path: "relative.txt" }, { path: "/h/x/y.md" }, null, { path: 3 }]);
  assert.deepEqual(list, [{ path: "/h/x/y.md", name: "y.md", isDir: false, size: 0, isSymlink: false }]);
});

test("in Quick Look Space and Esc close, the arrows move, Enter opens, and typing in a field is left alone", () => {
  const ql = Object.create(QuickLook.prototype);
  const done = [];
  Object.assign(ql, { items, index: 0, close: () => done.push("close"), show: (i) => done.push(["show", i]), openFile: async () => done.push("open") });
  ql.onKey(key(" "));
  ql.onKey(key("Escape"));
  ql.onKey(key("ArrowRight"));
  ql.onKey(key("ArrowLeft"));
  ql.onKey(key("Enter"));
  ql.onKey(key(" ", { target: { closest: (s) => (s.includes("input") ? {} : null) } }));
  ql.onKey(key("ArrowRight", { target: { closest: (s) => (s.includes("video") ? {} : null) } }));
  assert.deepEqual(done, ["close", "close", ["show", 1], ["show", -1], "open"]);
});

test("the Assistant can close Quick Look (files.quicklook.close), and closing a closed one is fine", async () => {
  const closed = [];
  const ql = new QuickLook({ requestClose: () => closed.push("closed") });
  assert.equal(typeof ql.closeLook, "function", "Quick Look declares a close command");
  ql.deactivate = () => { ql.items = []; };
  ql.items = [{ path: "/home/u/a.txt", name: "a.txt" }];
  ql.index = 0;
  const result = ql.closePreview();
  assert.deepEqual(closed, ["closed"]);
  assert.equal(result.open, false);
  assert.equal(ql.closePreview().alreadyClosed, true);
});
