#!/usr/bin/env node
// Animated human anatomy, end to end: 12 REAL organ models load, the heart and lungs animate at the chosen vitals, selection / layers /
// isolate / explode / presets work, every interaction is visible to an agent in the event log, sound is wired, and the whole thing
// survives an in-place hot reload WITH A PIXEL CHECK (a blank-but-"visible" scene once passed every structural check).
//   APPMAGE_UID=953 node human-anatomy-test.mjs --instance default      (dev VM; needs python3 + PIL on the host for the pixel check)
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { JustInstanceTransport } from "./JustInstanceTransport.js";
import { ExperienceRuntimeClient } from "./ExperienceRuntimeClient.js";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const instance = args.instance || "default";
const client = new ExperienceRuntimeClient(new JustInstanceTransport({ instance, repoRoot }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail) => { checks.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " " + JSON.stringify(detail) : ""}`); };

async function litPercent() {   // grab the VM screen and measure how much of the body area is actually drawn
  await run("just", ["write", "--instance", instance, "/tmp/vm-grim.sh", path.join(here, "vm-grim.sh")], { cwd: repoRoot });
  await run("just", ["run", "--instance", instance, "--", "bash /tmp/vm-grim.sh"], { cwd: repoRoot });
  const { stdout } = await run("just", ["run", "--instance", instance, "--", "base64 -w0 /tmp/shot.png"], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
  const png = path.join("/tmp", `anatomy-shot-${process.pid}.png`);
  await writeFile(png, Buffer.from(stdout.trim().split("\n").pop(), "base64"));
  const r = await run("python3", [path.join(here, "screen-lit.py"), png, "650", "230", "1270", "870"]);
  return Number(r.stdout.trim());
}

const base = path.join(repoRoot, "subsystems/web-runtime/experience-host/assets/default-project/src");
const ensured = await client.ensureProject();
const put = async (rel, text) => { const dest = `${ensured.path}/${rel}`; await client.makeProjectDir(path.posix.dirname(dest)); await client.writeProjectFile(dest, text); };
await put("src/entrypoints/human-anatomy.js", await readFile(path.join(base, "entrypoints/human-anatomy.js"), "utf8"));
await put("src/systems/anatomy.js", await readFile(path.join(base, "systems/anatomy.js"), "utf8"));
const session = await client.launch(ensured.path, "human-anatomy", "bounded");
await client.waitReady(session.id, { timeoutMs: 30000 });
const call = async (m, a = []) => { const r = await client.invoke(session.id, m, a); return r?.result ?? r?.value ?? r; };
const state = () => call("getAnatomyState");
const waitOrgans = async (n = 12) => { for (let i = 0; i < 45; i++) { if ((await state()).loaded.length >= n) return true; await sleep(2000); } return false; };
try {
  check("all 12 real organ models load (no internet stop, no failures)", await waitOrgans(), (await state()).loading);
  await sleep(2500);
  const s0 = await state();
  check("organs are in their body positions (12 loaded, none failed)", s0.loaded.length === 12 && Object.keys(s0.loading.failed).length === 0);
  const fid = await client.sendRequest(session.id, "runtime.getFidelity", {});
  check("organs are labelled real-asset; only the stage is illustrative", fid.counts["real-asset"] >= 12 && fid.counts.illustrative >= 1, fid.counts);
  const credits = await client.sendRequest(session.id, "runtime.getCredits", {});
  check("the atlas credit is recorded", credits.some((c) => /humanatlas|HuBMAP/i.test(c.attribution || "")), credits.length);
  check("the body is actually DRAWN (pixel check)", (await litPercent()) > 5);

  // motion: heart pulse follows the chosen rate, lungs expand and contract
  // measure the beat rate against the clock the reads actually happened on (each RPC read takes a noticeable fraction of a second)
  const rate = async () => { const a = await state(); const t0 = Date.now(); await sleep(5000); const b = await state(); return (b.heartPhase - a.heartPhase) / ((Date.now() - t0) / 1000) * 60; };
  await call("setPreset", ["rest"]); await sleep(800);
  const restRate = await rate();
  check("the heart beats at the rest rate (~72/min)", Math.abs(restRate - 72) < 10, { measured: Math.round(restRate) });
  await call("setPreset", ["run"]); await sleep(800);
  const runRate = await rate();
  check("the Run preset speeds the heart up (~150/min)", Math.abs(runRate - 150) < 18, { measured: Math.round(runRate) });
  const ys = []; for (let i = 0; i < 20; i++) { ys.push((await state()).organs.lungs.scale[1]); await sleep(300); }
  check("the lungs breathe (scale oscillates)", Math.max(...ys) - Math.min(...ys) > 0.02, { min: Math.min(...ys), max: Math.max(...ys) });
  await state(); await sleep(2500);
  const peak = (await state()).pulsePeak;
  check("the heart shows a strong double (lub-dub) pulse", peak > 0.5, { peak });

  // selection, focus dimming, layers, isolate, explode
  await call("select", ["heart"]); await sleep(1800);
  const sel = await state();
  check("selecting the heart focuses it and ghosts the other organs", sel.selected === "heart" && sel.organs.lungs.dim < 0.3 && sel.organs.heart.dim > 0.9, { lungsDim: sel.organs.lungs.dim });
  check("the selected heart is drawn clearly (pixel check)", (await litPercent()) > 20);
  await call("select", [null]); await sleep(800);
  await call("setLayer", ["respiratory", false]);
  check("hiding the respiratory system hides the lungs", (await state()).organs.lungs.visible === false);
  await call("setLayer", ["respiratory", true]);
  await call("isolate", ["circulatory"]);
  const iso = await state();
  check("isolating a system shows only it (plus the skin shell)", iso.organs.heart.visible && !iso.organs.lungs.visible && !iso.organs.liver.visible && iso.organs.skin.visible);
  await call("setLayer", ["respiratory", true]); for (const sys of ["digestive", "urinary", "lymphatic", "nervous"]) await call("setLayer", [sys, true]);
  await call("explode", [1]); await sleep(2500);
  check("the exploded view eases open", (await state()).explodeNow > 0.8);
  await call("explode", [0]);

  // an agent can see what the user did
  const ev = await client.getEvents(session.id, { prefix: "", limit: 300 });
  const names = new Set((ev.events || []).map((e) => e.event));
  check("the agent sees selections, layers, vitals and explode in the event log", ["anatomy.select", "anatomy.layer", "anatomy.vitals", "anatomy.explode", "anatomy.preset"].every((n) => names.has(n)), [...names].filter((n) => n.startsWith("anatomy")));

  // sound is wired (cues are requested when the user turns it on and the browser allows playback)
  await call("toggle", ["sound", true]); await sleep(3500);
  const aud = await call("getAudioState");
  check("sound cues fire for heartbeats/breaths once enabled", aud.total >= 1 && aud.sounds.some((x) => x.ready), { total: aud.total, sounds: aud.sounds.map((x) => `${x.name}:${x.ready}`) });
  await call("toggle", ["sound", false]);

  // hot reload of the entrypoint itself: state survives AND it still renders
  await call("setPreset", ["walk"]); await call("select", ["lungs"]); await call("setLayer", ["urinary", false]); await sleep(1500);
  const r = await client.reload(session.id, "entrypoints/human-anatomy");
  check("the entrypoint hot-reloads in place", r.kind === "entrypoint" && r.stateRestored === true, { generation: r.generation });
  await waitOrgans(); await sleep(4000);
  const after = await state();
  check("selection, vitals and layers survive the reload", after.selected === "lungs" && Math.round(after.vitals.bpm) === 95 && after.layers.urinary === false, { selected: after.selected, bpm: after.vitals.bpm });
  check("after the reload the body is still DRAWN (pixel check)", (await litPercent()) > 5);
  await call("select", [null]); await call("setLayer", ["urinary", true]); await sleep(2500);
  check("and drawn in the home view too", (await litPercent()) > 5);
  const errors = await client.sendRequest(session.id, "runtime.getErrors", {});
  check("no runtime errors", !errors?.some((e) => e.code === "RUNTIME_EXCEPTION"), errors?.map((e) => e.code));
} finally {
  await client.destroy(session.id);
}
process.exit(checks.every(Boolean) ? 0 : 1);
