#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import AutomationCatalogService from "../subsystems/web-runtime/apps/system-ui-server/src/server/automation/AutomationCatalogService.js";

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const systemRoot = path.join(repositoryRoot, "mkosi.extra", "usr", "share", "appmage", "automation");
const missingRoot = path.join(repositoryRoot, ".runtime", "catalog-validation-missing");

try {
  const service = new AutomationCatalogService(null, { systemRoot, userRoot: missingRoot });
  const result = await service.list({ namespace: "system" });
  process.stdout.write(`Automation Catalog valid: ${result.artifacts.length} system artifact(s).\n`);
} catch (error) {
  process.stderr.write(`Automation Catalog invalid [${error.code || "ERROR"}]: ${error.message}\n`);
  process.exitCode = 1;
}
