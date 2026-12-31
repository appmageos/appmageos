// The status bar shows the free space of the disk the open folder is on. It used to show one made-up sentence for every folder.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { FileStatusBar } from "../src/client/components/FileStatusBar.js";
import { OsFileManagerApp } from "../src/client/components/OsFileManagerApp.js";
import FileManagerRpc from "../../system-ui-server/src/server/rpc/FileManagerRpc.js";
import { freeSpaceAt } from "../../system-ui-server/src/server/helpers/storage-space.js";

function bar() {
  const made = [];
  const node = (tag, cls, text) => { const item = { tag, cls, textContent: text || "", children: [], dataset: {}, style: {}, append(...more) { this.children.push(...more); }, appendChild(more) { this.children.push(more); }, replaceChildren() { this.children = []; made.length = 0; }, setAttribute() {}, addEventListener() {} }; made.push(item); return item; };
  const b = Object.assign(Object.create(FileStatusBar.prototype), { app: { browser: { formatBytes: value => `${value / 1e9} GB` } }, items: [], selected: [], tasks: [], lastTask: null, space: null, el: node,
    t: (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => vars[name]) });
  b.container = node("footer");
  return { b, said: () => made.map(item => item.textContent).filter(text => /Free space/u.test(text)) };
}

test("the real numbers are shown, and nothing while they are not known", () => {
  const { b, said } = bar();
  b.render(); assert.deepEqual(said(), []);
  b.setSpace({ availableBytes: 3e9, totalBytes: 8e9 }); assert.deepEqual(said(), ["Free space: 3 GB of 8 GB"]);
  b.setSpace({ availableBytes: 0, totalBytes: 8e9 }); assert.deepEqual(said(), ["Free space: 0 GB of 8 GB"], "a full disk says so");
  b.setSpace({ availableBytes: null, totalBytes: null }); assert.deepEqual(said(), []);
});

test("an answer for a folder that is no longer open is dropped", async () => {
  let answer; const shown = [];
  const app = Object.create(OsFileManagerApp.prototype);
  Object.defineProperty(app, "currentPath", { value: "/a", writable: true });
  Object.assign(app, { rpc: () => new Promise(resolve => { answer = resolve; }), statusBar: { setSpace: value => shown.push(value) } });
  const first = app.refreshSpace(); app.currentPath = "/b"; answer({ availableBytes: 1, totalBytes: 2 }); await first;
  assert.deepEqual(shown, []);
  const second = app.refreshSpace(); answer({ availableBytes: 5, totalBytes: 9 }); await second;
  assert.deepEqual(shown, [{ availableBytes: 5, totalBytes: 9 }]);
});

test("the server measures the folder's own disk", async () => {
  const rpc = Object.assign(Object.create(FileManagerRpc.prototype), { getServices: async () => ({ user: {} }), resolvePathSecurely: (_user, value) => value });
  const [answer, real] = [await rpc.getFreeSpace({ directoryPath: os.tmpdir() }), await freeSpaceAt(os.tmpdir())];
  assert.equal(answer.totalBytes, real.totalBytes); assert.ok(answer.availableBytes >= 0 && answer.availableBytes <= answer.totalBytes);
  assert.deepEqual(await rpc.getFreeSpace({ directoryPath: "/no/such/folder" }), { availableBytes: null, totalBytes: null });
});

test("no made-up size is left in the interface", async () => {
  for (const file of ["../src/client/components/FileStatusBar.js", "../../system-ui-server/src/client/i18n/en.json"]) assert.doesNotMatch(await readFile(new URL(file, import.meta.url), "utf8"), /42 GB of 120 GB/u);
});
