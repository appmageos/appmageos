// The two rule sets of the checks (src/server/qa/RuleSets.js): a person's own video is stopped only when it is broken,
// a produced film keeps every strict rule, and a showcase project made before the sets existed keeps them too.
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { studioWindow } from "./fixtures/studio-window.js";
import { CHECKS, runQa } from "../src/server/qa/QaGate.js";
import { EVERYDAY, judge, rulesOf } from "../src/server/qa/RuleSets.js";
import { jobWords, refusedByChecks } from "../src/client/tabs/jobs.js";

setDefaultTimeout(60_000); // real files, on a machine that may be busy

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const t = (s, v = {}) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]);
let w, asked;
beforeEach(async () => {
  w = await studioWindow();
  asked = 0;
  w.service.renderer.render = async (doc, _state, { formatId }) => { // the checks are under test, not the encoder
    asked += 1;
    await writeFile(path.join(doc.dir, "renders", "r.mp4"), "video");
    return { key: `r${asked}`, file: "renders/r.mp4", format: { id: formatId ?? "wide" }, duration: 12 };
  };
});
afterEach(() => w.close());

const make = (name, ...args) => { const f = path.join(w.home, name); spawnSync("ffmpeg", ["-v", "error", "-y", ...args, f]); return f; };
const clip = () => make("beach.mp4", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=12", "-f", "lavfi", "-i", "sine=f=440:d=12", "-c:v", "libx264", "-preset", "ultrafast", "-shortest");
const song = () => make("song.wav", "-f", "lavfi", "-i", "sine=f=220:d=5");
async function video(files) {
  await w.run("createProject", { title: "Trip" });
  await w.run("addMedia", { files, place: true });
  await w.idle();
}
async function render(input) {
  const { job } = await w.run("startRender", input);
  await w.idle();
  return w.tab().jobs.find(j => j.id === job);
}
const patch = ops => w.service.projectPatch({ project: "trip", ops });
const media = async () => { const { dir, assets } = await w.service.open("trip").then(async d => ({ dir: d.dir, assets: (await d.state(w.service.registry)).assets.assets })); return path.join(dir, assets[0].media); };

describe.skipIf(!hasFfmpeg)("an everyday video", () => {
  test("without music it renders, with nothing said but the note", async () => {
    await video([clip()]);
    const job = await render();
    expect([job.status, job.qa.rules, job.qa.warnings]).toEqual(["done", "everyday", []]);
    expect(job.qa.notes.map(n => n.code)).toEqual(["no-music"]);
    expect(jobWords(job, t).note).toBeNull();
  });

  test("whose music stops part-way is made, with one line that says where", async () => {
    await video([clip(), song()]);
    const state = await (await w.service.open("trip")).state(w.service.registry);
    const at = state.presentation.tracks.findIndex(x => x.id === "music");
    const { loop, ...once } = state.presentation.tracks[at].clips[0];
    await patch([{ op: "replace", path: `/presentation/tracks/${at}/clips/0`, value: { ...once, duration: 5 } }]);
    const job = await render();
    expect(job.status).toBe("done");
    expect(job.qa.warnings.map(f => [f.check, f.code, f.at])).toEqual([["musicgap", "music-lost", 5]]);
    expect(jobWords(job, t).note).toBe("The music stops at 0:05.");
  });

  test("with a lost file is stopped, says which, and can't be rendered anyway", async () => {
    await video([clip()]);
    await rm(await media());
    const job = await render();
    expect([job.status, job.error.code, asked]).toEqual(["failed", "STUDIO_QA_FAILED", 0]);
    expect(jobWords(job, t).error).toBe("The file “beach.mp4” is gone. Add it again, or take it off the timeline.");
    expect(refusedByChecks(job)).toBe(false);
    const again = await w.service.renderStart({ project: "trip", qaOverride: { reason: "make it all the same" } });
    await w.idle();
    expect([w.service.jobs.get(again.id).job.status, asked]).toEqual(["failed", 0]);
  });

  test("with a damaged file is stopped, also when it was fine at the last check of the same video", async () => {
    await video([clip()]);
    expect((await render()).status).toBe("done");
    await writeFile(await media(), "not a video any more");
    const job = await render();
    expect(job.error.details.findings).toMatchObject([{ check: "files", code: "file-unreadable", data: { file: "beach.mp4" } }]);
    expect(asked).toBe(1);
  });

  test("text outside the picture and badly clipped sound, found by the render, stop it; Render anyway goes on and is logged", async () => {
    await video([clip()]);
    const found = { text: [{ clip: "title-1", at: 3, overflow: [{ text: "A very long title", box: [-90, 10, 700, 60], frame: [640, 360] }] }], sound: { truePeak: 3.2 } };
    const plain = w.service.renderer.render;
    let which = "onText";
    w.service.renderer.render = async (doc, state, options) => { await options[which]?.(which === "onText" ? found.text : found.sound); return plain(doc, state, options); };
    const long = await render();
    expect(jobWords(long, t).error).toBe("At 0:03, part of “A very long title” is outside the picture. Make it shorter.");
    expect(refusedByChecks(long)).toBe(true);
    await w.run("renderAnyway", { job: long.id });
    await w.idle();
    expect(asked).toBe(1);
    const log = await readFile(path.join((await w.service.open("trip")).dir, "renders/qa/overrides.jsonl"), "utf8");
    expect(JSON.parse(log.trim()).blockers).toEqual(["layout: 1 failing"]);
    which = "onSound";
    expect(jobWords(await render(), t).error).toBe("The sound is distorted because it is far too loud.");
    found.sound.truePeak = -0.4; // near full scale is not distortion
    expect((await render()).status).toBe("done");
    which = "onText";
    found.text[0].overflow[0].box = [-3, 10, 640, 60]; // a letter's empty box over the edge is not a cut word
    expect((await render()).status).toBe("done");
  });
});

describe.skipIf(!hasFfmpeg)("a film", () => {
  test("chosen by the project: no music stops it, as before", async () => {
    await video([clip()]);
    await patch([{ op: "add", path: "/presentation/qa", value: { rules: "film" } }]);
    const job = await render();
    expect(job.error.details.blockers).toEqual(["bed: 1 failing", "musicgap: 1 failing"]);
    expect(refusedByChecks(job)).toBe(true);
  });

  test("a project the showcase made before it could choose keeps the strict rules; a person's own does not get them", async () => {
    await w.service.projectCreate({ id: "old-film", title: "Old", kind: "video", formats: [{ id: "wide", width: 640, height: 360 }], actor: "showcase" });
    await w.service.projectCreate({ id: "mine", title: "Mine", kind: "video", formats: [{ id: "wide", width: 640, height: 360 }] });
    const of = async id => { const d = await w.service.open(id); return rulesOf(d, await d.state(w.service.registry)); };
    expect([await of("old-film"), await of("mine")]).toEqual(["film", "everyday"]);
  });
});

test("film leaves every finding as its check gave it; everyday only ever makes one lighter", () => {
  const all = CHECKS.flatMap(c => ["fail", "warn", "info"].map(severity => [c.id, { severity, message: "x" }]));
  for (const [id, f] of all) {
    expect(judge("film", id, [f])).toEqual([f]);
    const [mine] = judge("everyday", id, [f]);
    if (mine) expect(["info", "warn", "fail"].indexOf(mine.severity)).toBeLessThanOrEqual(["info", "warn", "fail"].indexOf(f.severity));
  }
  const ids = new Set([...CHECKS.map(c => c.id), "layout"]);
  for (const key of Object.keys(EVERYDAY)) expect(ids.has(key.split(":")[0])).toBe(true);
});

test("a check of taste that breaks does not stop a person's video; in a film it does", async () => {
  const plan = { duration: 5, layers: [], audio: null, get scenes() { throw new Error("broken"); } }, state = { presentation: {} };
  const status = async rules => (await runQa({ plan, state, rules, only: ["explained"] })).checks[0].status;
  expect([await status("everyday"), await status("film")]).toEqual(["skip", "error"]);
});
