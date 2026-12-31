#!/usr/bin/env node
// Fails when an AI model that people get without choosing it (a default, or one inside the image) has a licence that
// limits commercial use or was trained on research-only data, when any model has no record of its licence and training
// data, and when the image's licence text is not what the records say. The records: ModelRights.js.
//   node scripts/check-model-rights.mjs [--write]     --write makes the licence text again
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_MODELS_PER_PROVIDER } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/AICapabilities.js";
import { LOCAL_MODEL_CATALOG } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalog.js";
import { DEFAULT_LOCAL_MODELS } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelDefaults.js";
import { IMAGE_MODEL_RIGHTS, MODEL_RIGHTS, defaultProblems, limitsOf } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/ModelRights.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOTICE = "mkosi.extra/usr/share/licenses/appmage-ai-models/NOTICE.txt";

// Models that stay for now although they have a limit, each with what ends it. An entry that is no longer needed fails.
export const EXCEPTIONS = Object.freeze({
  
  "lfm2.5-1.2b-instruct": "until the next chat model for small computers is chosen",
  "all-minilm-l6-v2": "until the search model is replaced",
  "mxbai-embed-large": "until the search model is replaced",
});

const MODEL_FILE = /\.(?:onnx|tflite|gguf|safetensors|pt|pth|ort)$/u;
const FETCHED = /usr\/share\/appmage\/models\/[\w-]+/gu;

/** files: Git's file names; scripts: the text of the image build, which fetches models too. */
export function problems({ catalog = LOCAL_MODEL_CATALOG, rights = MODEL_RIGHTS, imageRights = IMAGE_MODEL_RIGHTS, defaults = DEFAULT_LOCAL_MODELS, exceptions = EXCEPTIONS, files = [], scripts = "" } = {}) {
  const found = [], needed = new Set();
  const free = (id, record) => {
    const bad = defaultProblems(id, record);
    if (bad.length && exceptions[id]) needed.add(id);
    else found.push(...bad);
  };
  for (const id of new Set(defaults)) free(id, rights[id]);
  for (const [id, record] of Object.entries(imageRights)) free(id, record);
  // A model a person chooses may have a limit, Settings shows it; its record must still be complete.
  for (const { id } of catalog) {
    const record = rights[id];
    if (!record || defaultProblems(id, record).length > limitsOf(record).length) found.push(`${id}: ModelRights.js has no complete record of its licence and training data`);
  }
  for (const id of Object.keys(rights)) if (!catalog.some((entry) => entry.id === id)) found.push(`${id} is in ModelRights.js but not in the catalogue`);
  const known = Object.values(imageRights).map((record) => record.path);
  const inImage = files.filter((file) => file.startsWith("mkosi.extra/") && MODEL_FILE.test(file)).map((file) => file.slice("mkosi.extra/".length));
  for (const file of new Set([...inImage, ...(scripts.match(FETCHED) || [])])) {
    if (!known.some((folder) => file === folder || file.startsWith(`${folder}/`))) found.push(`${file} is in the image but not in IMAGE_MODEL_RIGHTS`);
  }
  for (const id of Object.keys(exceptions)) if (!needed.has(id)) found.push(`EXCEPTIONS has ${id}, which no longer needs it; remove the entry`);
  return [...new Set(found)];
}

function block(id, record) {
  const limits = limitsOf(record).map((limit) => (limit.kind === "revenue"
    ? `  Limit: the licence allows commercial use only below a yearly revenue: ${limit.source}`
    : `  Limit: trained on ${limit.name}, which may only be used for research: ${limit.source}`));
  return [id, `  Licence: ${record.license} (${record.source})`,
    `  Trained on: ${record.data.about} (${record.data.source})${record.data.published ? "" : "; the publisher doesn't say in detail"}`,
    ...limits, ...record.credits.map((credit) => `  Credit: ${credit}`)].join("\n");
}

export function notice() {
  const part = (title, records) => `${title}\n\n${Object.entries(records).map(([id, record]) => block(id, record)).join("\n\n")}\n`;
  return `AI models of AppMageOS: licences, training data and credits
Made by scripts/check-model-rights.mjs --write from ModelRights.js.

${part("PART OF THE SYSTEM", IMAGE_MODEL_RIGHTS)}
${part("DOWNLOADED ONLY WHEN A PERSON CHOOSES IT (Settings > AI Models)", Object.fromEntries(Object.entries(MODEL_RIGHTS).filter(([id]) => !IMAGE_MODEL_RIGHTS[id])))}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const target = path.join(ROOT, NOTICE);
  if (process.argv.includes("--write")) {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, notice());
  }
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  const found = problems({ files, defaults: [...DEFAULT_LOCAL_MODELS, ...Object.values(DEFAULT_MODELS_PER_PROVIDER["local-ai-engine"])], scripts: readFileSync(path.join(ROOT, "scripts/build-os.sh"), "utf8") });
  let written = null;
  try { written = readFileSync(target, "utf8"); } catch { /* missing: said below */ }
  if (written !== notice()) found.push(`${NOTICE} is not what ModelRights.js says; run node scripts/check-model-rights.mjs --write`);
  for (const line of found) process.stderr.write(`Model rights: ${line}\n`);
  if (!found.length) process.stdout.write(`Model rights: ${Object.keys(MODEL_RIGHTS).length + Object.keys(IMAGE_MODEL_RIGHTS).length} models, ${Object.keys(EXCEPTIONS).length} named exceptions.\n`);
  process.exitCode = found.length ? 1 : 0;
}
