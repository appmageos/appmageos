// The pre-recorded system sentences' clips (system-ui-server/src/server/ai/systemSentences.js):
// what is missing or stale, read by scripts/check-voice-clips.mjs and check-agent-runtime-docs.mjs.
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import {
  CLIPS_MANIFEST, clipProblems, loadClipDictionaries,
} from "../../subsystems/web-runtime/apps/system-ui-server/src/server/ai/systemSentences.js";

/** ["en: \"Sentence…\" is stale", ...] for every clip that is missing or stale (or untranslated). */
export async function voiceClipFindings() {
  const manifest = await readFile(CLIPS_MANIFEST, "utf8").then(JSON.parse).catch(() => null);
  if (!manifest) return [`${CLIPS_MANIFEST}: missing; run \`just voice-clips\``];
  const dictionaries = await loadClipDictionaries();
  return clipProblems(manifest, dictionaries, { exists: existsSync })
    .map(({ key, language, problem }) => `voice clip ${language} "${key.slice(0, 60)}${key.length > 60 ? "…" : ""}" is ${problem}; run \`just voice-clips\``);
}
