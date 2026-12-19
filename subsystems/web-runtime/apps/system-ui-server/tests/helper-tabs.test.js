// b3 on a test VM (2026-12-11): a background helper's browser.navigate (no tabId) took over the tab the person's
// newsletter sign-up was filling; two page submits failed and the reply narrated "the browser tab has moved".
import { test } from "node:test";
import assert from "node:assert/strict";
import { HelperTabs, tabIdIn } from "../src/server/ai/tools/HelperTabs.js";

const target = { surface: "app:browser", controllerInstanceId: "c1", generation: 1, windowInstanceId: "w1" };
const cmd = (id, value) => ({ target, kind: "command", id, ...(value ? { value } : {}) });

test("a helper's first navigation opens its own background tab, later commands use that tab", () => {
  const tabs = new HelperTabs();
  const first = tabs.plan(cmd("browser.navigate", { url: "http://venues.localhost:8481/" }), "subagent-sa-1");
  assert.deepEqual(first.args.id, "browser.tab.new");
  assert.deepEqual(first.args.value, { url: "http://venues.localhost:8481/", background: true });
  const result = tabs.after(first, { ok: true, data: { results: [{ value: { result: { id: "tab_v", tabId: "tab_v", active: false } } }] } }, "subagent-sa-1");
  assert.match(result.note, /tab of your own \(tabId tab_v\)/u);
  assert.equal(tabs.plan(cmd("browser.page.read", {}), "subagent-sa-1").args.value.tabId, "tab_v");
  assert.equal(tabs.plan(cmd("browser.navigate", { url: "http://x/" }), "subagent-sa-1").args.value.tabId, "tab_v");
});

test("a helper never acts on the person's tab or another helper's", () => {
  const tabs = new HelperTabs();
  tabs.after({ record: { prefix: "browser." } }, { tabId: "tab_a" }, "subagent-sa-a");
  assert.equal(tabs.plan(cmd("browser.page.submit", { tabId: "tab_a" }), "subagent-sa-b").refused.code, "NOT_YOUR_TAB");
  assert.equal(tabs.plan(cmd("browser.page.submit", { tabId: "tab_person" }), "subagent-sa-a").refused.code, "NOT_YOUR_TAB");
  assert.equal(tabs.plan(cmd("browser.page.click", { ref: 3 }), "subagent-sa-b").refused.code, "OPEN_YOUR_OWN_TAB");
  assert.deepEqual(tabs.plan(cmd("browser.tab.new", { url: "http://y/" }), "subagent-sa-b").args.value, { url: "http://y/", background: true });
});

test("the person's own conversation and other apps are unchanged", () => {
  const tabs = new HelperTabs();
  const args = cmd("browser.navigate", { url: "http://z/" });
  assert.equal(tabs.plan(args, "t1796944445716_yi6cv9").args, args);
  const other = cmd("files.open", { path: "/x" });
  assert.equal(tabs.plan(other, "subagent-sa-1").args, other);
  assert.equal(tabIdIn({ a: [{ b: { tabId: 7 } }] }), "7");
  assert.equal(tabIdIn({ a: 1 }), null);
});

test("the semantic UI tool plans every call through HelperTabs", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/server/ai/tools/AgentToolRegistry.js", import.meta.url), "utf8");
  assert.match(src, /case "os_semantic_ui": \{\n[^\n]*\n\s*const plan = \(this\._helperTabs \?\?= new HelperTabs\(\)\)\.plan\(args, scope\?\.threadId\);/u);
});
