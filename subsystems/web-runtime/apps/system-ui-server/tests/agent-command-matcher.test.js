// The commands an agent is shown are generated from the packs and chosen
// deterministically -- no hand-kept index, no embeddings. This table is the contract: a pack
// change that stops a common request finding its command fails here, not in a conversation.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCommandRegistry, PACKS } from "../src/server/ai/commands/index.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";
import { terms } from "../src/server/ai/commands/CommandMatcher.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const registry = createCommandRegistry();
const top = (message, profile, n = 1) => registry.match(message, PROFILES[profile].grants, { limit: n, min: 3 }).map((m) => m.command.path);

// [message, profile, expected command, within the first n]
const TABLE = [
  ["preview installing a CLI tool in my default Box and show download size and access", "text", "app plan", 1],
  ["list my application Boxes with access settings", "text", "machines box list", 1],
  ["install an app in a Box", "text", "app install", 1],
  ["what's on my calendar tomorrow", "voice", "calendar tomorrow", 1],
  ["what is on today", "voice", "calendar today", 1],
  ["add a dentist appointment on Monday at 10", "voice", "calendar create", 1],
  ["move my appointment to Thursday", "voice", "calendar update", 1],
  ["record my screen", "voice", "record start", 1],
  ["stop recording", "voice", "record stop", 1],
  ["change the wallpaper", "voice", "wallpaper change", 1],
  ["play some radio", "voice", "media radio", 1],
  ["what is playing", "voice", "media status", 1],
  ["search the web for the weather in Chennai", "voice", "web search", 1],
  ["did we talk about the trip last week", "voice", "memory search", 1],
  ["okay bye", "voice", "voice end", 1],
  ["you can close now", "voice", "voice end", 1],
  ["show me the list on screen", "voice", "voice show", 1],
  ["wave at me", "voice", "voice spark", 1],
  ["turn up the brightness", "voice", "controls set", 1],
  ["how bright is my screen", "voice", "controls status", 1],
  ["set the volume to 30", "voice", "controls set", 1],
  ["turn off wifi", "voice", "controls set", 1],
  ["what's my battery level", "voice", "controls status", 1],
  ["what's the phone number of Priya", "voice", "contacts search", 1],
  ["tidy up my downloads folder", "voice", "agent spawn", 2],
  ["read my notes file", "voice", "files read", 1],
  ["send priya a message on whatsapp", "text", "chat send", 1],
  ["remind me in 10 minutes to stretch", "text", "agent triggers create", 1],
  ["call the clinic and book a slot", "text", "voip call", 2],
  ["find TODO in my project", "text", "files find", 1],
  ["run the build script in the terminal", "text", "shell run", 1],
  ["create a strong password for the guest wifi", "text", "secrets generate", 1],
];

test("common requests find their command (deterministic table)", () => {
  const misses = TABLE.filter(([message, profile, expected, n]) => !top(message, profile, n).includes(expected))
    .map(([message, profile, expected, n]) => `${profile} "${message}": expected ${expected} in top ${n}, got ${JSON.stringify(top(message, profile, 3))}`);
  assert.deepEqual(misses, []);
});

test("matching is deterministic and limited to the agent's grants", () => {
  const a = registry.match("record my screen and send it", PROFILES.text.grants, { limit: 5 });
  const b = registry.match("record my screen and send it", PROFILES.text.grants, { limit: 5 });
  assert.deepEqual(a.map((m) => [m.command.path, m.score]), b.map((m) => [m.command.path, m.score]));
  assert.ok(!top("run the build script in the terminal", "voice", 5).includes("shell run"), "voice has no shell");
  assert.deepEqual(terms("Recording the screens"), ["record", "screen"]);
});

test("the quick reference is generated per profile, stable and within budget", () => {
  const voice = registry.quickReference(PROFILES.voice.grants, { named: false });
  assert.equal(voice, createCommandRegistry().quickReference(PROFILES.voice.grants, { named: false }), "same packs, same bytes");
  assert.match(voice, /^calendar: today \| tomorrow/mu);
  assert.doesNotMatch(voice, /^shell:/mu);
  assert.ok(voice.length < 1600, `voice quick reference ${voice.length} chars`);
  // 2400 -> 2600 (2026-12-08): the store listing/publisher key and account release/use/link-google
  // commands were added on purpose (2436 chars). The whole text prompt is ~9 KB (~2.3k tokens),
  // inside the text budget of 3-4k tokens including tools; the cap still stops unplanned growth.
  // 2600 -> 2700 (2026-12-09, browser form): required named inputs show in the text
  // reference ("create new <kind> <id> {name, request}"); without them scene 8's first call
  // ("create new app subscriptions") was refused. Voice leaves them out (above, unchanged).
  // 2700 -> 2800 (2026-12-09, showcase bugs): a positional choice of up to five values shows them
  // ("create new <theme|widget|applet|experience|app>"); read as free text, the model sent
  // "create new project ..." in scene 8. About 25 tokens.
  // 2800 -> 2850 (2026-12-10, s05): "calendar remind <text> {at}" -- a reminder at a time is a
  // desktop notification, not a phone message or an event made up at the current time.
  // 2850 -> 3000 (2026-12-12): Studio's commands joined the os tool (one definition with
  // os-cfg); a large namespace now lists only its everyday commands and "+N more" (reference:
  // "summary"), so the 59 Studio commands cost one line of about 150 chars.
  // 3000 -> 3200 (2026-12-12): every os-cfg group joins the os tool; a summary namespace
  // with no everyday command is only named, on one closing "also" line (machines: 9 chars), so
  // the groups still to move cost a word each. Inside the 3-4k text budget.
  // 2026-12-16: the power namespace took it to 3306. Not raised: the per-line
  // "(docs <topic>)" pointers went instead (2820); the prompt's guides section and --help carry them.
  const text = registry.quickReference(PROFILES.text.grants);
  assert.ok(text.length < 3200, `text quick reference ${text.length} chars`);
  assert.doesNotMatch(text, /\(docs agent\./u, "guide pointers live in the guides section and --help, not on every line");
  assert.equal(registry.quickReference(PROFILES.phone.grants), "call: hangup | digits <digits> | wait | handoff {reason} | report {status, summary} | consult {question}");
});

test("suggestions carry the usage line and an example call", () => {
  const [first] = registry.suggest("search the web for the weather", PROFILES.voice.grants);
  assert.equal(first.id, "cmd:web search");
  assert.match(first.text, /^web search <query> -- /u);
  assert.match(first.text, /e\.g\. os\(\{"cmd":"web search train strike Chennai today"\}\)/u);
  const again = registry.suggest("search the web for the weather", PROFILES.voice.grants, { exclude: new Set(["cmd:web search"]) });
  assert.ok(!again.some((s) => s.id === "cmd:web search"), "a command already shown in the conversation is not repeated");
});

// Completeness: an agent is never left without the how.
test("every command with arguments has an example, and every example is a valid call", async () => {
  const problems = [];
  for (const command of registry.commands.values()) {
    const shape = command.args?.shape || command.args?._def?.schema?.shape || {};
    const required = Object.values(shape).some((s) => !s.isOptional());
    if (required && !(command.examples || []).length) problems.push(`${command.path}: no example`);
    for (const ex of command.examples || []) {
      const out = await registry.resolve({ cmd: ex.cmd || command.path, args: ex.args }, { readRpc: async () => ({ state: "recording", recordingId: "r1" }) });
      // A valid call that looked for the person's own things (a contact, a playlist, a display) in this empty test data.
      if (out.result && ["NOT_FOUND", "NOTHING_TO_PLAY", "DISPLAY_NOT_FOUND"].includes(out.result.code)) continue;
      // A view that reads and answers (accounts status: part of one account) answers here directly.
      if (out.result && out.result.ok !== false && !out.result.code) continue;
      if (out.result) problems.push(`${command.path}: example ${JSON.stringify(ex)} -> ${out.result.code}: ${out.result.problems || out.result.error}`);
      else if (out.command !== command.path) problems.push(`${command.path}: example resolves to ${out.command}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every docs link names an installed guide topic", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(here, "../../../../../project/docs/ai-agent/manifest.json"), "utf8"));
  const topics = new Set(manifest.topics.map((t) => t.id));
  const links = PACKS.flatMap((pack) => [pack.docs, ...Object.values(pack.commands).map((c) => c.docs)].filter(Boolean).map((d) => [pack.namespace, d]));
  assert.deepEqual(links.filter(([, d]) => !topics.has(d)), []);
});

// 2026-12-04: "what's" left a stray "s" that matched the intent "that's all", so voice end was
// suggested for "what's playing right now" -- a hint that could end the call.
test("contractions and possessives are not words; voice hints never offer ending the call", async () => {
  const { terms } = await import("../src/server/ai/commands/CommandMatcher.js");
  assert.deepEqual(terms("what's playing today's"), ["play", "today"]);
  const r = createCommandRegistry();
  const grants = [...PROFILES.voice.grants, "!voice *", "!call *"];
  for (const say of ["what's playing right now", "search the web for today's weather", "find Priya's phone number"]) {
    assert.ok(!r.suggest(say, grants, { limit: 2, min: 5 }).some((s) => s.id.startsWith("cmd:voice")), say);
  }
  assert.deepEqual(r.suggest("show me that as a list", grants, { limit: 2, min: 5 }), [], "no filler for a follow-up");
  assert.deepEqual(r.suggest("what's playing right now", grants, { limit: 2, min: 5 }).map((s) => s.id), ["cmd:media status"]);
});

test("exact declared intent preserves use vs show and the requested action", () => {
  for (const [query, expected] of [
    [" USE saved   password! ", "secrets fill"],
    ["fill my login", "secrets fill"],
    ["show me my password", "secrets show"],
    ["my saved passwords", "secrets list"],
    ["record my screen", "record start"],
    ["stop recording", "record stop"]
  ]) assert.deepEqual(top(query, "text"), [expected], query);
  assert.equal(top("use saved password", "voice", 8)[0], "secrets fill");
});
