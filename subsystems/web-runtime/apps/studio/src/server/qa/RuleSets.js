// Which findings of the checks matter for this project. The checks themselves are the same for every video; a project
// chooses the set of rules they are judged by (presentation.qa.rules):
//
//   everyday   the default, for a person's own video. Only what means a broken file stops a final render: a file that is
//              gone or can't be read, an empty timeline (the compiler refuses it), text outside the picture, sound that
//              clips badly. What is probably a mistake is a warning, and the video is made. Taste is a note.
//   film       the strict rules of a produced film (the showcase): every finding counts as its check gives it.
//
// A finding is named by its check, or by check:code where one check has findings of different weight.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { readJsonSafe } from "@appmage/app-sdk/server";

export const RULE_SETS = Object.freeze(["everyday", "film"]);

/** What a check's failure is in an everyday video; anything not named here is a note. */
export const EVERYDAY = Object.freeze({
  files: "stop",
  layout: "stop",                       // text outside the picture (found while the titles are drawn)
  engine: "stop",                       // only when the caller names the engine it wants
  "audio:clipping-badly": "stop",
  "audio:clipping": "warn",
  "musicgap:music-lost": "warn",
  duplicates: "warn",
  privacy: "warn",
  "narration:voice-cut": "warn",
  "narration:voice-silent": "warn",
  "capture:take-unreadable": "stop",
  bed: "drop",                          // musicgap says the same in one line
});
const SEVERITY = { stop: "fail", warn: "warn", note: "info" };
const WEIGHT = { info: 0, warn: 1, fail: 2 };

/** A check's findings as the set judges them: never harder than the check itself was. */
export function judge(rules, check, findings) {
  if (rules !== "everyday") return findings;
  return findings.flatMap(f => {
    const level = EVERYDAY[`${check}:${f.code}`] ?? EVERYDAY[check] ?? "note";
    if (level === "drop") return [];
    const severity = SEVERITY[level];
    return [WEIGHT[severity] < WEIGHT[f.severity] ? { ...f, severity } : f];
  });
}

/** Whether a failure of this check can stop a render under the set. */
export const canStop = (rules, check) => rules !== "everyday" || Object.entries(EVERYDAY).some(([k, v]) => v === "stop" && k.split(":")[0] === check);

/**
 * The project's set. One made by the showcase before projects could choose names none; its history says who made it,
 * and it keeps the strict rules.
 */
export async function rulesOf(doc, state) {
  const named = state.presentation?.qa?.rules;
  if (RULE_SETS.includes(named)) return named;
  const dir = path.join(doc.dir, "history");
  const files = (await readdir(dir).catch(() => [])).filter(f => /^\d{6}\.json$/.test(f)).sort();
  for (const f of new Set([files[0], files.at(-1)].filter(Boolean))) if ((await readJsonSafe(path.join(dir, f), null))?.actor === "showcase") return "film";
  return "everyday";
}
