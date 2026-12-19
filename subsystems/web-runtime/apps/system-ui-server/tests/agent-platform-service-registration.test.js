import assert from "node:assert/strict";
import test from "node:test";

import AutomationCatalogService from "../src/server/services/AutomationCatalogService.js";
import AutomationExecutionService from "../src/server/services/AutomationExecutionService.js";
import CreatorService from "../src/server/services/CreatorService.js";
import ProjectWorkspaceService from "../src/server/services/ProjectWorkspaceService.js";

test("agent platform domain services have discoverable top-level registration entries", () => {
  assert.equal(AutomationCatalogService.name, "AutomationCatalogService");
  assert.equal(AutomationExecutionService.name, "AutomationExecutionService");
  assert.equal(CreatorService.name, "CreatorService");
  assert.equal(ProjectWorkspaceService.name, "ProjectWorkspaceService");
});
