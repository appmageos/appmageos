// A spoken file name matches the file on disk, with or without the model's own wildcards
// (corpus run 5, 2026-12-05: "*Agentic AI*" found nothing; the file is Agentic-AI-in-AppMageOS-short.mp4).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spokenNameGlob } from "../src/server/ai/tools/AgentToolRegistry.js";

// The glob semantics rg --iglob uses for a base name: * is any run, ? one character, case-insensitive.
const globMatches = (glob, name) => new RegExp(`^${glob.split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\-]/gu, "\\$&"))).join("")}$`, "iu").test(path.basename(name));
const FILE = "Agentic-AI-in-AppMageOS-short.mp4";

test("spoken words match a file named with dashes, dots or underscores", () => {
  assert.equal(globMatches(spokenNameGlob("agentic ai short"), FILE), true);
  assert.equal(globMatches(spokenNameGlob("Agentic AI in AppMageOS short"), FILE), true);
});

test("the model's own wildcards are kept, and its spaces match any separator", () => {
  assert.equal(globMatches(spokenNameGlob("*Agentic AI*"), FILE), true);
  assert.equal(globMatches(spokenNameGlob("*.mp4"), FILE), true);
  assert.equal(globMatches(spokenNameGlob("*.mkv"), FILE), false);
  assert.equal(spokenNameGlob("*Agentic AI*"), "*Agentic*AI*");
});
