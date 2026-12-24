#!/usr/bin/env node
// Root installs an AI model for every account only when its hash is in ai-models.json (shared_store.py). That list
// is made from the desktop's catalogue, so there is one place to add a model. The deny-list check compares them.
//   node scripts/generate-ai-model-list.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOCAL_MODEL_CATALOG } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalog.js";

const TARGET = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../mkosi.extra/usr/lib/appmage/ai-models.json");

export function modelList(catalog = LOCAL_MODEL_CATALOG) {
  const list = {};
  for (const entry of catalog) {
    const variants = entry.variants.filter((variant) => !variant.unpublished);
    if (!variants.length) continue;
    const files = Object.assign({}, ...variants.map((variant) => variant.sha256));
    for (const name of variants.flatMap((variant) => variant.hfFiles || [variant.hfFile])) {
      if (!/^[0-9a-f]{64}$/u.test(files[name] || "")) throw new Error(`${entry.id}: ${name} has no SHA-256`);
    }
    list[`${entry.kind}/${entry.id}`] = { files, archive: variants.find((variant) => variant.archive)?.archiveDir || null };
  }
  return `${JSON.stringify(list, null, 2)}\n`;
}

export function modelListProblem() {
  return readFileSync(TARGET, "utf8") === modelList() ? null : "ai-models.json is not what the model catalogue says; run node scripts/generate-ai-model-list.mjs";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) writeFileSync(TARGET, modelList());
