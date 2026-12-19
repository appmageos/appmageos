#!/usr/bin/env node
// Plays "The Vanishing Emerald" end to end through the agent interface and checks that every beat is visible to an
// agent in the event log (ExperienceRuntimeRpc.getEvents).  APPMAGE_UID=953 node detective-comic-test.mjs --instance default
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance: args.instance || "default", repoRoot }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail) => { checks.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " " + JSON.stringify(detail) : ""}`); };
const base = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src");
const ensured = await client.ensureProject();
const put = async (rel, text) => { const dest = `${ensured.path}/${rel}`; await client.makeProjectDir(path.posix.dirname(dest)); await client.writeProjectFile(dest, text); };
await put("src/entrypoints/detective-comic.js", await readFile(path.join(base, "entrypoints/detective-comic.js"), "utf8"));
await put("src/systems/comic.js", await readFile(path.join(base, "systems/comic.js"), "utf8"));
const session = await client.launch(ensured.path, "detective-comic", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
const call = async (m, a = []) => { const r = await client.invoke(session.id, m, a); return r?.result ?? r?.value ?? r; };
let seq = 0;
const newEvents = async (prefix = "comic.") => { const r = await client.getEvents(session.id, { sinceSeq: seq, prefix, limit: 200 }); seq = Math.max(seq, r.lastSeq ?? seq); return r.events || []; };
try {
  check("starts on panel I", (await call("getComicState")).pageId === "street");
  await call("next"); await sleep(400);
  check("hall panel gates progress until 2 clues are found", (await call("next")).ok === false);
  await call("inspect", ["glass"]); await call("inspect", ["prints"]);
  check("clues are recorded", (await call("getComicState")).clues.length === 2);
  check("2 clues unlock the next panel", (await call("next")).ok === true); await sleep(400);
  await call("question", ["curator"]); await call("question", ["dealer"]);
  check("2 suspects questioned unlock the next panel", (await call("next")).ok === true); await sleep(400);
  const wrong = await call("accuse", ["guard"]);
  check("a wrong accusation is rejected and the story waits", wrong.correct === false && (await call("next")).ok === false);
  const right = await call("accuse", ["dealer"]);
  check("the right accusation is accepted", right.correct === true);
  check("panel V (chase) opens", (await call("next")).ok === true);
  let done = false; for (let i = 0; i < 40 && !done; i++) { await sleep(500); done = (await call("getComicState")).chase.done; }
  check("the rooftop chase finishes", done);
  check("last panel reached", (await call("next")).ok === true && (await call("getComicState")).pageId === "end");
  const ev = await newEvents("comic.");
  const names = ev.map((e) => e.event);
  check("the agent can see page changes in the event log", names.filter((n) => n === "comic.page").length >= 6, { pages: names.filter((n) => n === "comic.page").length });
  check("the agent can see each clue, suspect and the accusation", ["comic.clue.found", "comic.suspect.questioned", "comic.accusation", "comic.chase.pounce"].every((n) => names.includes(n)), [...new Set(names)]);
  const acc = ev.filter((e) => e.event === "comic.accusation").map((e) => e.payload);
  check("both accusations are logged with the outcome", acc.length === 2 && acc[0].correct === false && acc[1].correct === true, acc.map((a) => `${a.id}:${a.correct}`));
  const audio = await call("getAudioState");
  check("sound cues played for the story beats", audio.total >= 8, { total: audio.total, recent: audio.recent });
  check("sounds are loaded by the engine", audio.sounds.length >= 5 && audio.sounds.filter((s) => s.ready).length >= 5, audio.sounds.filter((s) => s.ready).length);
  const errors = await client.sendRequest(session.id, "runtime.getErrors", {});
  check("no runtime errors", !errors?.length, errors);
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every(Boolean) ? 0 : 1);
