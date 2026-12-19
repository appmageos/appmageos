// The preview follows its document by itself ("push changes to the preview page so that I don't
// have to refresh and hit apply"): pushed revisions, polling as the fallback, state kept, errors shown and cleared.
import { test, expect, describe } from "bun:test";
import { mkdtemp, writeFile, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PlanFollower, planIdentity, changedScenes, updateNote } from "../src/client/preview/PlanFollower.js";
import { PreviewEngine, soundSources } from "../src/client/preview/PreviewEngine.js";
import { PreviewLive, planEvent, sseFrame, RETRY_MS } from "../src/server/services/PreviewLive.js";

const manifest = (revision, { error = null, scenes, layers, duration = 60 } = {}) => ({
  planKey: `k-${revision}`, revision, tier: "final", range: { from: 0, to: duration }, error,
  plan: { fps: 30, duration, format: { id: "wide" }, scenes: scenes ?? [{ id: "s01", start: 0 }, { id: "s02", start: 30 }], layers: layers ?? [], audio: [] },
  media: {}, overlays: {}, audio: { sources: {} },
});

/** Timers run by hand; a fake EventSource; plan.json answers from a queue (the last one repeats). */
function harness({ answers, push = true } = {}) {
  const timers = new Map(); let nextId = 1;
  const t = { setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id) };
  const fire = async (pred = () => true) => { for (const [id, x] of [...timers]) if (pred(x)) { timers.delete(id); await x.fn(); } };
  const sources = [];
  class FakeES {
    constructor(url) { this.url = url; this.handlers = {}; this.closed = false; sources.push(this); }
    addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
    send(type, data) { for (const fn of this.handlers[type] ?? []) fn({ data: JSON.stringify(data) }); }
    close() { this.closed = true; }
  }
  const fetched = [];
  const queue = [...answers];
  const fetch = async url => { fetched.push(url); const a = queue.length > 1 ? queue.shift() : queue[0]; if (a instanceof Error) throw a; return { json: async () => a }; };
  const applied = [], errors = [];
  const f = new PlanFollower({ planUrl: "/l/plan.json", eventsUrl: push ? "/l/events" : null, fetch, EventSource: FakeES, timers: t,
    apply: async m => { applied.push(m.revision); }, onError: e => errors.push(e) });
  return { f, timers, fire, sources, fetched, applied, errors, queue };
}

describe("PlanFollower: revision pickup", () => {
  test("a pushed revision is fetched and applied at once, with no click and no reload", async () => {
    const h = harness({ answers: [manifest("r2")] });
    h.f.start(manifest("r1"));
    expect(h.sources[0].url).toBe("/l/events");
    h.sources[0].send("plan", { revision: "r1", planKey: "k-r1", error: null }); // the hello: what is shown
    expect(h.fetched).toEqual([]);
    expect(h.f.state().mode).toBe("push");
    await h.f.onEvent({ revision: "r2", planKey: "k-r2", error: null });
    expect(h.fetched).toEqual(["/l/plan.json"]);
    expect(h.applied).toEqual(["r2"]);
    expect(h.f.loaded).toBe(planIdentity(manifest("r2")));
  });

  test("no stream (a proxy buffers it): after the hello timeout it polls plan.json and still applies", async () => {
    const h = harness({ answers: [manifest("r1"), manifest("r3")] });
    h.f.start(manifest("r1"));
    await h.fire(x => x.ms === 6000); // no hello: the stream is given up
    expect(h.sources[0].closed).toBe(true);
    expect(h.f.state().mode).toBe("poll");
    await h.fire(x => x.ms === 2000); // a poll: same plan, nothing applied
    expect(h.applied).toEqual([]);
    await h.fire(x => x.ms === 2000); // the next poll: r3
    expect(h.applied).toEqual(["r3"]);
  });

  test("without EventSource or an events URL it polls from the start", async () => {
    const h = harness({ answers: [manifest("r2")], push: false });
    h.f.start(manifest("r1"));
    expect(h.sources.length).toBe(0);
    await h.fire(x => x.ms === 2000);
    expect(h.applied).toEqual(["r2"]);
  });

  test("checks asked for during an apply run once, after it; a server restart keeps what is shown", async () => {
    const h = harness({ answers: [manifest("r2"), new Error("ECONNREFUSED"), manifest("r4")] });
    h.f.applyPlan = async m => { await new Promise(r => setTimeout(r, 5)); h.applied.push(m.revision); };
    h.f.start(manifest("r1"));
    await Promise.all([h.f.check(), h.f.check(), h.f.check()]); // two asked meanwhile: one more fetch, not two
    expect(h.fetched.length).toBe(2);
    expect(h.applied).toEqual(["r2"]);                            // the failed fetch changed nothing
    expect(h.f.loaded).toBe(planIdentity(manifest("r2")));
    await h.f.check();
    expect(h.applied).toEqual(["r2", "r4"]);
  });
});

describe("PlanFollower: compile errors", () => {
  test("a failed newer edit shows the error and keeps the plan; a later revision that compiles clears it", async () => {
    const err = { stage: "compile", revision: "r2", problems: ["clip c: unknown template param 'tone'"] };
    const h = harness({ answers: [{ ...manifest("r1"), error: err }, manifest("r3")] });
    h.f.start(manifest("r1"));
    h.sources[0].send("plan", { revision: "r1", planKey: "k-r1", error: err }); // pushed: same plan, an error
    expect(h.errors).toEqual([err]);
    expect(h.applied).toEqual([]);
    await h.f.check(); // plan.json says the same: nothing new reported
    expect(h.errors).toEqual([err]);
    await h.f.check(); // r3 compiled
    expect(h.applied).toEqual(["r3"]);
    expect(h.errors).toEqual([err, null]);
  });

  test("a 503 with only an error (nothing compiled since a restart) keeps playing and shows it; a proxy's error page changes nothing", async () => {
    const err = { stage: "compile", problems: ["not compiled yet"] };
    const h = harness({ answers: [{ kind: "studio-preview", error: err }, null] });
    h.f.start(manifest("r1"));
    await h.f.check();
    expect(h.applied).toEqual([]);
    expect(h.errors).toEqual([err]);
    await h.f.check(); // not JSON
    expect(h.errors).toEqual([err]);
  });
});

describe("the toast names what changed", () => {
  const take = (clipId, at, extra = {}) => ({ clipId, type: "media", media: `t/${clipId}.mp4`, at, duration: 10, ...extra });
  test("only the scene whose clips changed, even when it grew and moved the scenes after it", () => {
    const a = manifest("r1", { scenes: [{ id: "s04a", start: 0 }, { id: "s04b", start: 10 }, { id: "s05", start: 20 }], duration: 30, layers: [take("a", 0), take("b", 10), take("c", 20)] });
    const b = manifest("r2", { scenes: [{ id: "s04a", start: 0 }, { id: "s04b", start: 10 }, { id: "s05", start: 22 }], duration: 32, layers: [take("a", 0), take("b", 10, { duration: 12, volume: 0.5 }), take("c", 22)] });
    expect(changedScenes(a, b)).toEqual(["s04b"]);
    expect(updateNote(a, b)).toBe("Updated · s04b");
    expect(updateNote(a, a)).toBe("Updated");
  });
});

describe("the engine keeps what did not change", () => {
  test("swapPlan keeps the playhead and play state, unchanged takes and live sounds; changed sound restarts", async () => {
    const layer = (clipId, extra) => ({ clipId, type: "media", mediaKind: "video", media: `t/${clipId}.mp4`, at: 0, duration: 30, in: 0, hasAudio: true, volume: 1, ...extra });
    const m = (rev, voice) => ({ planKey: rev, revision: rev, tier: "final", range: { from: 0, to: 40 }, plan: { fps: 30, duration: 40, format: { id: "wide" }, layers: [layer("take")], audio: [{ clipId: "vo", media: "v/vo.wav", at: 5, duration: 4 }] },
      media: { "t/take.mp4": "proxies/take.mp4" }, overlays: {}, audio: { gainDb: 2, sources: { "t/take.mp4": "audio/take.m4a", "v/vo.wav": voice } } });
    const oldM = m("r1", "v/vo.wav"), newM = m("r2", "v/vo2.wav");
    let now = 6.2;
    const el = () => ({ style: {} });
    const sound = src => ({ src, el: { pause() { this.paused = true; }, removeAttribute() { this.src = null; }, load() {}, paused: false } });
    const takeSound = sound("audio/take.m4a"), voSound = sound("v/vo.wav");
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      manifest: oldM, plan: oldM.plan, stats: {}, listeners: new Set(), audioMode: "live", master: { gain: { value: 1 } },
      sounds: new Map([["take#audio", takeSound], ["vo", voSound]]),
      clock: { playing: true, time: () => now, set: t => { now = t; } },
      clips: new Map([["take", { kind: "media", layer: oldM.plan.layers[0], box: el(), el: el(), group: undefined }]]),
      render() {}, emit() {}, settled: async () => true, buildAudio() {}, unmount() { throw new Error("nothing unmounts"); },
    });
    const rec = e.clips.get("take");
    expect(soundSources(newM).get("vo")).toBe("v/vo2.wav");
    const r = await e.swapPlan(newM);
    expect(r).toEqual({ kept: 1, dropped: 0, t: 6.2, soundsKept: 1 });
    expect(e.clock.playing).toBe(true);               // still playing, at the same time
    expect(e.clips.get("take")).toBe(rec);            // the decoded take stays
    expect(e.sounds.get("take#audio")).toBe(takeSound); // its sound element too
    expect(takeSound.el.paused).toBe(false);
    expect(e.sounds.has("vo")).toBe(false);           // the changed line stops and comes back from the new file
    expect(voSound.el.paused).toBe(true);
    expect(e.master.gain.value).toBeCloseTo(10 ** (2 / 20));
  });

  test("a longer revision is applied in place (the old page reloaded on any length change)", async () => {
    const src = await Bun.file(new URL("../src/client/preview/PreviewPage.js", import.meta.url)).text();
    expect(src).not.toMatch(/next\.range\?\.from !== manifest\.range/);
    expect(src).not.toMatch(/updatePending: true/);                 // never waits for a click
    expect(src).toMatch(/const \{ from, to \} = engine\.range; \/\/ a newer revision/); // seek keys follow the new length
  });
});

describe("the server pushes revisions and retries failures", () => {
  async function fixture() {
    const dir = await mkdtemp(path.join(tmpdir(), "follow-"));
    for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) await writeFile(path.join(dir, f), "{}");
    await mkdir(path.join(dir, "compositions"));
    return dir;
  }
  const touch = async file => { await writeFile(file, String(Math.random())); const later = new Date(Date.now() + 5000); await utimes(file, later, later); };

  test("a failed compile is tried again after its delay without a document change (a server-side fix clears it)", async () => {
    const dir = await fixture();
    let clock = 0, fail = true, n = 0;
    const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { now: () => clock,
      compile: async () => { n++; return fail ? { problems: ["clip c: unknown param tone"], state: { revision: "r2" } } : { rev: `r${n}` }; } });
    live.manifest = async (_s, c) => ({ manifest: { revision: c.rev, planKey: "k", pending: [] }, serve: new Map() });
    const spec = { project: "p" };
    expect((await live.planJson(spec)).status).toBe(503);
    expect((await live.planJson(spec)).status).toBe(503);
    expect(n).toBe(1);                // not every request
    fail = false;
    clock += RETRY_MS[0];
    const r = await live.planJson(spec);
    expect(n).toBe(2);
    expect(r.body.error).toBe(null);
    expect(r.body.revision).toBe("r2");
  });

  test("a reloaded template library (a new plugins generation in the stamp) recompiles a failed revision at once", async () => {
    const dir = await fixture();
    const registry = { generation: 1 };
    let fail = true, n = 0;
    const live = new PreviewLive({ open: async () => ({ dir }), registry }, Error, { now: () => 0,
      compile: async () => { n++; return fail ? { problems: ["unknown param"], state: { revision: "r1" } } : { rev: "r1" }; } });
    live.manifest = async (_s, c) => ({ manifest: { revision: c.rev, planKey: "k", pending: [] }, serve: new Map() });
    await live.planJson({ project: "p" });
    fail = false;
    registry.generation = 2; // no wait for the retry delay
    expect((await live.planJson({ project: "p" })).body.error).toBe(null);
    expect(n).toBe(2);
  });

  test("subscribe: the current plan at once, a new one when the document changes, errors too; one watcher per document", async () => {
    const dir = await fixture();
    let n = 0, fail = false;
    const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { watchMs: 20, heartbeatMs: 60_000,
      compile: async () => { n++; return fail ? { problems: ["bad"], state: { revision: "rx" } } : { rev: `r${n}` }; } });
    live.manifest = async (_s, c) => ({ manifest: { revision: c.rev, planKey: `k${c.rev}`, pending: [] }, serve: new Map() });
    const got = [], other = [];
    const until = async pred => { for (let i = 0; i < 200 && !pred(); i++) await new Promise(r => setTimeout(r, 10)); };
    const off = live.subscribe({ project: "p" }, (ev, d) => got.push([ev, d]));
    const off2 = live.subscribe({ project: "p" }, (ev, d) => other.push([ev, d]));
    expect(live.watchers.size).toBe(1);
    await until(() => got.length >= 1 && other.length >= 1);
    expect(got[0]).toEqual(["plan", { revision: "r1", planKey: "kr1", error: null }]);
    await touch(path.join(dir, "timeline.json"));
    await until(() => got.length >= 2);
    expect(got[1][1].revision).toBe("r2");
    fail = true;
    await touch(path.join(dir, "timeline.json"));
    await until(() => got.length >= 3);
    expect(got[2][1]).toMatchObject({ revision: "r2", error: { problems: ["bad"] } }); // still the last good plan
    off(); off2();
    expect(live.watchers.size).toBe(0);
    expect(sseFrame("plan", { a: 1 })).toBe('event: plan\ndata: {"a":1}\n\n');
    expect(planEvent(null)).toEqual({ revision: null, planKey: null, error: null });
  });

  test("the events path streams over both routes (session and LAN)", async () => {
    const dir = await fixture();
    const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({ rev: "r1" }), watchMs: 20 });
    live.manifest = async (_s, c) => ({ manifest: { revision: c.rev, planKey: "k", pending: [] }, serve: new Map() });
    expect(await live.resolve({ project: "p" }, "events")).toEqual({ events: true, cache: "no-store" });
    const reader = live.eventStream({ project: "p" }).getReader();
    let text = "";
    while (!text.includes("event: plan")) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toMatch(/^retry: 2000\n\n/);
    expect(text).toContain('"revision":"r1"');
    await reader.cancel();
    expect(live.watchers.size).toBe(0);
    const route = await Bun.file(new URL("../src/server/services/StudioPreview.js", import.meta.url)).text();
    expect(route).toContain("live.eventStream(spec)");
    const lan = await Bun.file(new URL("../src/server/services/PreviewLan.js", import.meta.url)).text();
    expect(lan).toContain("this.live.subscribe(spec");
  });
});
