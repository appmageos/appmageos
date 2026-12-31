// Task Manager: the view is the title, one search in the centre filters the current table,
// and the monitoring scope and the health status trail. Each item is a task-manager command except
// widening the scope, which asks an administrator and stays the person's own (human-only). The
// in-page header and per-view search/scope/refresh toolbars are gone, and the real declaration fits
// at 1200 and 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { taskManagerComponent } from "./helpers/task-manager-component-fixture.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function manager() {
  const app = taskManagerComponent();
  app.model.isLive = () => true;
  app.t = (text, vars = {}) => text.replace(/\{(\w+)\}/gu, (_m, key) => vars[key] ?? "");   // no translation table in node
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  return app;
}

test("Task Manager's title bar: the search sends the current view, the scope and the health status run their commands", async () => {
  const app = manager();
  try {
    app.activeTab = "services";
    let clicks = await clickEveryTitlebarItem(app, { query: "pipe" });
    assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
      ["task-manager.filter.set", ["task-manager.filter.set", { view: "services", query: "pipe" }]],
      ["task-manager.scope.widen", null],
      ["task-manager.scope.release", ["task-manager.scope.release", {}]],
      ["task-manager.refresh", ["task-manager.refresh", {}]]
    ]);
    assert.equal(clicks[1].humanOnly, true, "widening the scope is an administrator approval, never a command");
    app.activeTab = "processes";
    clicks = await clickEveryTitlebarItem(app, { query: "alpha" });
    assert.deepEqual(clicks[0].ran, ["task-manager.filter.set", { view: "processes", query: "alpha" }]);
  } finally { app.destroy(); }
});

test("Task Manager's title bar follows the view, the scope and the sampler's health", () => {
  const app = manager();
  try {
    const spec = app.titlebarSpec();
    const [widen, release, health] = spec.trailing;
    app.activeTab = "overview";
    assert.equal(spec.title.text(), "Overview");
    assert.equal(spec.center.hidden(), true, "Overview has nothing to search");
    assert.deepEqual([widen.hidden(), release.hidden()], [true, true], "scope only on Processes and Services");
    app.activeTab = "processes";
    assert.equal(spec.center.hidden(), false);
    assert.deepEqual([widen.hidden(), release.hidden(), widen.label()], [false, true, "Current user"]);
    app.allScope = true;
    assert.deepEqual([widen.hidden(), release.hidden()], [true, false]);
    app.allScope = false; app.activeTab = "services";
    assert.equal(widen.label(), "User services");
    app.filter.services = "pipe";
    assert.equal(spec.center.value(), "pipe", "each view keeps its own filter");
    app.activeTab = "processes"; app.processApplicationId = "app-1"; app.processApplicationName = "Files";
    assert.equal(spec.title.text(), "Processes for Files");
    assert.deepEqual([health.label(), health.icon()], ["System is running smoothly", "heart-pulse"]);
    app.snapshot = { ...app.snapshot, summary: { health: { level: "critical", label: "Memory is almost full" } } };
    assert.deepEqual([health.label(), health.icon()], ["Memory is almost full", "exclamation-octagon"]);
  } finally { app.destroy(); }
});

test("Task Manager's in-page header and per-view search, scope and refresh controls are gone", async () => {
  const source = await readFile(new URL("../src/client/components/OsTaskManagerApp.js", import.meta.url), "utf8");
  for (const old of ["tm-header", "tm-health", "tm-search", "tm-scope-toggle", "tm-refresh-services", "tm-refresh-startup", "data-filter"]) assert.ok(!source.includes(old), `${old} is gone`);
  assert.match(source, /titlebar: \(app\) => app\.titlebarSpec\(\)/u);
  const model = await readFile(new URL("../src/client/TaskManagerModel.js", import.meta.url), "utf8");
  assert.ok(!model.includes(".tm-search") && !model.includes(".tm-title"), "the model reads filters and the title from state, not the page");
});

test("Task Manager's title bar fits at 1200 and 400 px, in both directions", { timeout: 60_000 }, async (t) => {
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const app = manager();
  try {
    app.activeTab = "processes";
    const stills = process.env.TITLEBAR_STILLS || null;
    const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Resources", stills, name: "task-manager" });
    const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Resources", widths: [400], dir: "rtl", stills, name: "task-manager" });
    for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
    assert.deepEqual(ltr[1200].steps, []);
  } finally { app.destroy(); }
});

test("a language change leaves the window's name Resources (TASKM-8)", () => {
  const app = manager();
  try {
    const titles = [];
    app.setWindowTitle = title => { titles.push(title); };
    app.retranslateUi = () => {};
    app.onLanguageChanged("es", "ltr");
    assert.ok(!titles.includes("Task Manager"), titles.join(", "));
  } finally { app.destroy(); }
});
