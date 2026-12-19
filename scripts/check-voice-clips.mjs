#!/usr/bin/env node
// Fails when a pre-recorded system sentence (ai/systemSentences.js) has no current clip in a clip
// language: missing, or its words (the English key or its translation) changed since it was
// recorded. `just voice-clips` renders the missing and stale ones.
import process from "node:process";
import { voiceClipFindings } from "./lib/voice-clips.mjs";

const findings = await voiceClipFindings();
if (findings.length) {
  process.stderr.write(`Voice clips are not current (${findings.length}):\n- ${findings.join("\n- ")}\n`);
  process.exit(1);
}
process.stdout.write("Voice clips current.\n");
