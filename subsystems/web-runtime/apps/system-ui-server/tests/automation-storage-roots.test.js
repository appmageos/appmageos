import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import AutomationCatalogService from "../src/server/automation/AutomationCatalogService.js";
import AutomationExecutionService from "../src/server/automation/AutomationExecutionService.js";

test("Automation catalog and history ignore relative XDG data paths", () => {
  const previous = process.env.XDG_DATA_HOME;
  const home = path.join(os.tmpdir(), "automation-test-home");
  try {
    process.env.XDG_DATA_HOME = "relative-data-home";
    const catalog = new AutomationCatalogService(null, { home });
    const execution = new AutomationExecutionService({}, { home });
    assert.equal(catalog.roots.user, path.join(home, ".local", "share", "appmage", "automation"));
    assert.equal(execution.historyRoot, path.join(home, ".local", "share", "appmage", "automation", "executions"));

    process.env.XDG_DATA_HOME = path.join(home, "custom-data");
    assert.equal(new AutomationCatalogService(null, { home }).roots.user, path.join(home, "custom-data", "appmage", "automation"));
    assert.equal(new AutomationExecutionService({}, { home }).historyRoot, path.join(home, "custom-data", "appmage", "automation", "executions"));

    assert.throws(() => new AutomationCatalogService(null, { home: "relative-home" }), error => error.code === "INVALID_STORAGE_ROOT");
    assert.throws(() => new AutomationCatalogService(null, { home, systemRoot: "relative-system-root" }), error => error.code === "INVALID_STORAGE_ROOT");
    assert.throws(() => new AutomationCatalogService(null, { home, userRoot: "relative-user-root" }), error => error.code === "INVALID_STORAGE_ROOT");
    assert.throws(() => new AutomationExecutionService({}, { home, historyRoot: "relative-history" }), error => error.code === "INVALID_STORAGE_ROOT");
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
  }
});
