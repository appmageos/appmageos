// The title bar's search box (docs: app-titlebar) shows what the app searches for, also while it has the focus.
import test from "node:test";
import assert from "node:assert/strict";
import { AppTitlebar } from "../src/client/components/app-shell/TitlebarSlots.js";

/** A search box the person is in, over an app whose search is `query`. */
function box(t) {
  const listeners = {}, app = { query: "" }, ran = [], open = [], old = globalThis.document;
  const node = () => ({ dataset: {}, style: {}, setAttribute() {}, toggleAttribute() {}, append() {}, prepend() {}, addEventListener() {} });
  const input = { ...node(), value: "", addEventListener: (name, run) => { listeners[name] = run; } };
  globalThis.document = { activeElement: input };
  t.after(() => { globalThis.document = old; });
  const bar = Object.create(AppTitlebar.prototype);
  Object.assign(bar, { t: (key) => key, label() {}, el: (tag) => (tag === "input" ? input : node()), run: (item, { query }) => { ran.push(query); return new Promise((done) => open.push(done)); }, sync: () => bar.syncSearch(item) });
  const item = { command: "x", param: "query", debounceMs: 1, value: () => app.query };
  bar.renderSearch(item, node());
  const show = (query) => { app.query = query; bar.syncSearch(item); return input.value; };
  const type = async (words, wait = 5) => { input.value = words; listeners.input(); if (wait) await new Promise((resolve) => setTimeout(resolve, wait)); };
  // The app's searches are over.
  const over = async () => { for (const done of open.splice(0)) done(); await new Promise((resolve) => setTimeout(resolve, 5)); return input.value; };
  show("");
  return { show, type, over, ran };
}

test("a search set or cleared by the Assistant is in the box, also while the person is in it", async (t) => {
  const { show, type, over, ran } = box(t);
  await type("lake");
  assert.deepEqual(ran, ["lake"]);
  assert.equal(show("lake"), "lake");
  await over();
  assert.equal(show("subject:invoice"), "subject:invoice");
  assert.equal(show(""), "");
});

test("a late answer to earlier typing doesn't replace the words that are typed now", async (t) => {
  const { show, type, over } = box(t);
  await type("la"); await type("lake ");
  assert.equal(show("la"), "lake ");
  assert.equal(show("lake"), "lake ", "not even its last space");
  assert.equal(await over(), "lake ", "nor when the search is over");
  await type("lake h", 0);
  assert.equal(show("lake"), "lake h");
  assert.equal(show("other"), "lake h", "what is still being typed wins");
});
