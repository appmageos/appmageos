// The preview's loading and caching ("if the asset is not downloaded, it either buffers or replays
// the same frame"). The cause: the engine trusted a whole-file fetch into the HTTP cache (which evicts large proxies,
// and is all a plain-http link has) and let a "cached" take play from HAVE_CURRENT_DATA; the element ran dry, the
// clock went on, and drift correction seeked the video back (frames shown again), and after 8 s a stalled layer was
// "given up" and played as it was. These pin the replacement: files kept whole by content id in the page's own store
// (an edit fetches only new ids), a look-ahead that fetches the playhead's files first on several connections, an
// update that switches once its files near the playhead are in, and a stall that waits cleanly, never seeking back.
// The browser proof (cold and warm profiles, LAN and internet profiles, an edit mid-play) is tests/browser/preview-loading.
import { describe, test, expect } from "bun:test";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile, utimes } from "node:fs/promises";
import { schedule, wantsOf, changedIds, untilUse, horizonFor, connectionsFor, PreviewLoader, Meter, HORIZON_MIN, HORIZON_MAX } from "../src/client/preview/PreviewLoader.js";
import { MemoryStore, MediaStore, openStore, evictionOrder } from "../src/client/preview/MediaStore.js";
import { PreviewEngine, layerBlocker, driftAction, stallAction } from "../src/client/preview/PreviewEngine.js";
import { PreviewHost } from "../src/client/preview/PreviewHost.js";
import { fileFacts, fileId } from "../src/server/services/PreviewLive.js";
import { pickEncoding, encodeBody, compressible } from "../src/server/services/PreviewLan.js";

const layer = (clipId, media, at, duration = 10) => ({ clipId, type: "media", mediaKind: "video", media, at, duration, in: 0 });
/** A film of takes t0..t(n-1), 10 s each, every take with its 540p and 1080p file; `swap` replaces takes' files. */
function film(n = 6, { swap = {}, revision = "r1" } = {}) {
  const layers = [], media = {}, hd = {}, sizes = {}, ids = {};
  for (let k = 0; k < n; k++) {
    const name = swap[k] ?? `t${k}`;
    const rel = `m/${name}.mp4`;
    layers.push(layer(`v${k}`, rel, k * 10));
    media[rel] = `proxies/${name}-540.mp4`; hd[rel] = `proxies/${name}-1080.mp4`;
    sizes[media[rel]] = 1e6; sizes[hd[rel]] = 4e6;
    ids[media[rel]] = media[rel]; ids[hd[rel]] = hd[rel];
  }
  return { live: true, planKey: revision, revision, tier: "final", quality: "540p", range: { from: 0, to: n * 10 },
    plan: { fps: 30, duration: n * 10, format: { id: "wide" }, layers, audio: [] }, media, qualities: { "1080p": hd }, sizes, ids, overlays: {}, audio: { sources: {} } };
}
const file = (bytes = 16) => new Response(new Uint8Array(bytes), { status: 200, headers: { "Content-Length": String(bytes) } });
const until = async ok => { for (let i = 0; i < 500 && !ok(); i++) await new Promise(r => setTimeout(r, 2)); };

describe("files are kept by content id: an edit fetches only what changed", () => {
  test("the manifest's ids name each file's content; diffing two revisions by id gives exactly the new files", () => {
    const a = film(6), b = film(6, { swap: { 2: "e2" }, revision: "r2" });
    expect(changedIds(a, b).sort()).toEqual(["proxies/e2-1080.mp4", "proxies/e2-540.mp4"]);
    expect(changedIds(a, a)).toEqual([]);
    const w = wantsOf(b);
    expect(w.filter(x => x.kind === "media").map(x => x.url)).toContain("proxies/e2-540.mp4");
    expect(w.find(x => x.url === "proxies/e2-1080.mp4")).toMatchObject({ kind: "hd", base: "proxies/e2-540.mp4", made: true });
    // a manifest without ids (a bundle): the loader names a file by its absolute url, never by a path two links share
    const { ids, ...noIds } = a;
    expect(wantsOf(noIds, { fallbackId: u => `url:http://x/l1/${u}` }).find(x => x.url === "proxies/t0-540.mp4").id).toBe("url:http://x/l1/proxies/t0-540.mp4");
  });

  test("after an edit the loader fetches only the new files; every other one plays from the store at once", async () => {
    const fetched = [];
    const store = await new MemoryStore().open();
    const loader = new PreviewLoader({ store, url: u => `http://x/l/${u}`, fetch: async u => { fetched.push(u); return file(); } });
    await loader.setPlan(film(6));
    loader.tick(0, { playing: false });
    await until(() => loader.wants.filter(w => w.kind !== "hd").every(w => loader.has(w.id)));
    expect(fetched.length).toBe(6);
    fetched.length = 0;
    const r = await loader.setPlan(film(6, { swap: { 2: "e2" }, revision: "r2" }));
    expect(r.reused).toBe(5);
    expect(loader.available("proxies/t3-540.mp4")).toBe(true);
    await until(() => loader.available("proxies/e2-540.mp4"));
    expect(fetched).toEqual(["http://x/l/proxies/e2-540.mp4"]); // the one new take; nothing fetched again
    loader.stop();
  });

  test("the server gives a content-named file its name as id, a page its text hash, a document file its path, size and time", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ids-"));
    const logo = path.join(dir, "logo.png");
    await writeFile(logo, "png");
    const serve = new Map([["proxies/a-p540q30.mp4", { file: path.join(dir, "missing.mp4") }], ["compositions/ov-k.html", { html: "<p>x</p>" }], ["media/logo.png", { file: logo }], ["media/gone.png", { file: path.join(dir, "gone.png") }]]);
    const one = await fileFacts(serve);
    expect(one.ids["proxies/a-p540q30.mp4"]).toBe("proxies/a-p540q30.mp4"); // named by the take's hash, made or not
    expect(one.ids["compositions/ov-k.html"]).toMatch(/^h-[0-9a-f]{24}$/);
    expect(one.ids["media/logo.png"]).toMatch(/^f-[0-9a-f]{24}$/);
    expect(one.ids["media/gone.png"]).toBeUndefined();
    expect(one.sizes["media/logo.png"]).toBe(3);
    const later = new Date(Date.now() + 60_000);
    await utimes(logo, later, later);
    expect((await fileFacts(serve)).ids["media/logo.png"]).not.toBe(one.ids["media/logo.png"]); // a changed file is a new id
    expect(fileId("media/x.png", { html: "a" })).toBe(fileId("media/y.png", { html: "a" }));
  });

  test("the store evicts least recently used files over its budget, never one the playing plan uses", async () => {
    const entries = [{ id: "a", bytes: 5, usedAt: 1 }, { id: "b", bytes: 5, usedAt: 2 }, { id: "c", bytes: 5, usedAt: 3 }];
    expect(evictionOrder(entries, 10)).toEqual(["a"]);
    expect(evictionOrder(entries, 10, new Set(["a"]))).toEqual(["b"]);
    expect(evictionOrder(entries, 4, new Set(["a", "b", "c"]))).toEqual([]);
    const store = await new MemoryStore({ budget: 10 }).open();
    await store.pin(["keep"]);
    await store.put("keep", new Blob([new Uint8Array(6)]));
    await store.put("x", new Blob([new Uint8Array(6)]));
    expect(store.has("keep")).toBe(true);
    expect(store.has("x")).toBe(false); // over budget: the unpinned one goes
  });
});

describe("look-ahead: the playhead's files first, the whole film behind", () => {
  const wants = wantsOf(film(30)); // 300 s
  const have = set => id => set.has(id);

  test("urgent files in the order the playhead reaches them, on 2-4 connections by round trip", () => {
    const r = schedule({ wants, have: have(new Set()), inflight: new Map(), t: 0, rttMs: 2 });
    expect(r.start.map(s => [s.want.url, s.cls])).toEqual([["proxies/t0-540.mp4", "urgent"], ["proxies/t1-540.mp4", "urgent"]]);
    expect(schedule({ wants, have: have(new Set()), inflight: new Map(), t: 0, rttMs: 200 }).start.length).toBe(4);
    expect([connectionsFor(2), connectionsFor(80), connectionsFor(200)]).toEqual([2, 3, 4]);
    // from 95 s: the take on screen (90..100) first, then what follows; nothing before the playhead
    const mid = schedule({ wants, have: have(new Set()), inflight: new Map(), t: 95, rttMs: 200 });
    expect(mid.start.map(s => s.want.url)).toEqual(["proxies/t9-540.mp4", "proxies/t10-540.mp4", "proxies/t11-540.mp4", "proxies/t12-540.mp4"]);
  });

  test("the horizon grows with how much of the link playing takes (rate × bytes per film second ÷ throughput)", () => {
    expect(horizonFor({ filmBps: 1e5, throughput: 1e7 })).toBe(HORIZON_MIN + 2);
    expect(horizonFor({ filmBps: 5e5, throughput: 1e6 })).toBe(105);
    expect(horizonFor({ filmBps: 5e5, rate: 2, throughput: 1e6 })).toBe(180);
    expect(horizonFor({ filmBps: 1e7, throughput: 1e6 })).toBe(HORIZON_MAX);
    expect(horizonFor({ filmBps: 1e5, throughput: null })).toBe(HORIZON_MIN + 30); // not measured yet
  });

  test("the rest of the film is fetched only when nothing urgent waits, at most two at a time; urgent work takes a background connection back", () => {
    const inHorizon = new Set(wants.filter(w => w.kind !== "hd" && untilUse(w, 0) <= 60).map(w => w.id));
    const idle = schedule({ wants, have: have(inHorizon), inflight: new Map(), t: 0, rttMs: 200 });
    expect(idle.start.map(s => s.cls)).toEqual(["idle", "idle"]);
    expect(idle.start[0].want.url).toBe("proxies/t7-540.mp4"); // the next beyond the horizon
    // a seek far ahead: urgent files wait for a connection, and a background fetch with much left gives its up
    const inflight = new Map([["proxies/t7-540.mp4", { cls: "idle", remaining: 5e6 }], ["proxies/t8-540.mp4", { cls: "idle", remaining: 1e5 }],
      ["a", { cls: "urgent", remaining: 1 }], ["b", { cls: "urgent", remaining: 1 }]]);
    const seek = schedule({ wants, have: have(inHorizon), inflight, t: 250, rttMs: 200 });
    expect(seek.start).toEqual([]);
    expect(seek.abort).toEqual(["proxies/t7-540.mp4"]); // the one almost done finishes
  });

  test("a file the picture needs within 15 s has the link to itself: the background neither starts nor keeps a big fetch", () => {
    // all in except take 9 (90..100 s), which is being fetched; the playhead at 80 s; a far 1080p fetch has 4 MB left
    const all = new Set(wants.filter(w => w.kind !== "hd" && w.url !== "proxies/t9-540.mp4").map(w => w.id));
    const inflight = new Map([["proxies/t9-540.mp4", { cls: "urgent", remaining: 1e6 }], ["proxies/t20-1080.mp4", { cls: "upgrade", remaining: 4e6 }]]);
    const r = schedule({ wants, have: have(all), inflight, t: 80, rttMs: 200, quality: "1080p" });
    expect(r.start).toEqual([]);
    expect(r.abort).toEqual(["proxies/t20-1080.mp4"]); // the old scheduler let it share the link while take 9 was late
    // the same fetch needed in 40 s: the background goes on beside it
    expect(schedule({ wants, have: have(all), inflight, t: 50, rttMs: 200, quality: "1080p" }).abort).toEqual([]);
  });

  test("at 1080p the 540p files are what playing needs; 1080p ones use the bandwidth left, and fill the far film directly", () => {
    const all540 = new Set(wants.filter(w => w.kind === "media").map(w => w.id));
    const r = schedule({ wants, have: have(all540), inflight: new Map(), t: 0, rttMs: 2, quality: "1080p" });
    expect(r.start.map(s => [s.want.url, s.cls])).toEqual([["proxies/t0-1080.mp4", "upgrade"], ["proxies/t1-1080.mp4", "upgrade"]]);
    // nothing in: urgent 540p first, never a 1080p file before them
    const cold = schedule({ wants, have: have(new Set()), inflight: new Map(), t: 0, rttMs: 200, quality: "1080p" });
    expect(cold.start.every(s => s.cls === "urgent" && s.want.kind === "media")).toBe(true);
    // a take whose 1080p file is in needs no 540p one
    const hdIn = new Set(["proxies/t0-1080.mp4"]);
    expect(schedule({ wants, have: have(hdIn), inflight: new Map(), t: 0, rttMs: 2, quality: "1080p" }).start[0].want.url).toBe("proxies/t1-540.mp4");
    // beyond the horizon at 1080p: the 1080p file, not a 540p one that would only be replaced
    const near = new Set(wants.filter(w => untilUse(w, 0) <= 60).map(w => w.id));
    const far = schedule({ wants, have: have(near), inflight: new Map(), t: 0, rttMs: 2, quality: "1080p" });
    expect(far.start.map(s => s.want.url)).toEqual(["proxies/t7-1080.mp4", "proxies/t8-1080.mp4"]);
  });

  test("a 1080p file not made yet (live link, no size) is never asked for; a file that failed waits before the next try", () => {
    const m = film(3);
    delete m.sizes["proxies/t0-1080.mp4"];
    const w = wantsOf(m);
    expect(w.find(x => x.url === "proxies/t0-1080.mp4").made).toBe(false);
    const all540 = new Set(w.filter(x => x.kind === "media").map(x => x.id));
    expect(schedule({ wants: w, have: id => all540.has(id), inflight: new Map(), t: 0, quality: "1080p" }).start.map(s => s.want.url)).toEqual(["proxies/t1-1080.mp4", "proxies/t2-1080.mp4"]);
    const failed = new Map([["proxies/t0-540.mp4", 5000]]);
    expect(schedule({ wants: w, have: () => false, inflight: new Map(), failedUntil: failed, now: 1000, t: 0 }).start[0].want.url).toBe("proxies/t1-540.mp4");
  });

  test("throughput is measured over the time fetches ran, and the round trip from the first byte", () => {
    let now = 0;
    const m = new Meter({ now: () => now });
    m.start(); now = 1000; m.bytes(1e6); now = 2000; m.bytes(1e6); m.stop();
    expect(Math.round(m.throughput())).toBe(1e6);
    now = 10_000; // idle since: the last measure stands
    expect(Math.round(m.throughput())).toBe(1e6);
    m.firstByte(150); m.firstByte(150);
    expect(Math.round(m.rtt)).toBe(150);
  });

  test("a 503 (still being made) is tried again later, and the file plays once it comes in", async () => {
    let n = 0;
    const timers = { setTimeout: (fn, ms) => setTimeout(fn, ms >= 5000 ? ms : Math.min(ms, 5)), clearTimeout: id => clearTimeout(id) };
    const store = await new MemoryStore().open();
    // time runs 1000× fast for the loader: its 1 s retry delay passes in a millisecond
    const loader = new PreviewLoader({ store, url: u => u, timers, now: () => performance.now() * 1000, fetch: async () => (++n < 3 ? new Response("being made", { status: 503, headers: { "Retry-After": "0" } }) : file()) });
    await loader.setPlan(film(1));
    const ok = await loader.need(["proxies/t0-540.mp4"], { timeoutMs: 8000 }); // tried again after 1 s each time
    expect(ok).toBe(true);
    expect(n).toBe(3);
    expect(loader.srcFor("proxies/t0-540.mp4")).toMatch(/^blob:/);
    loader.stop();
  });
});

describe("an update switches atomically, once its files near the playhead are in", () => {
  test("prepareFor fetches the new revision's files around the playhead first, while the current plan plays on", async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const fetched = [];
    const store = await new MemoryStore().open();
    const loader = new PreviewLoader({ store, url: u => u, fetch: async u => { fetched.push(u); if (u.includes("e1")) await gate; return file(); } });
    const a = film(6);
    for (const u of Object.values(a.media)) await store.put(u, new Blob([new Uint8Array(4)])); // the current plan's files are in
    await loader.setPlan(a);
    let now = 12;
    const e = Object.assign(Object.create(PreviewEngine.prototype), { loader, quality: "540p", audioMode: "live", hdUsable: new Set(), clock: { time: () => now, rate: 1 }, emit() {} });
    const b = film(6, { swap: { 1: "e1", 5: "e5" }, revision: "r2" });
    let done = null;
    const p = e.prepareFor(b, { timeoutMs: 5000 }).then(r => { done = r; });
    await until(() => fetched.length > 0);
    expect(fetched[0]).toBe("proxies/e1-540.mp4");       // e1 plays at 10..20 (on screen): first, before anything else
    await until(() => fetched.length > 1);
    expect(loader.available("proxies/e5-540.mp4")).toBe(true); // e5 (50 s) comes in behind, but is not waited for
    expect(done).toBe(null);                              // e1 still loading: the current plan plays on
    expect(loader.available("proxies/t1-540.mp4")).toBe(true); // the plan on screen keeps its files
    release();
    await p;
    expect(done).toMatchObject({ ready: true, missing: 0 });
    loader.stop();
  });

  test("PreviewHost applies a newer revision only after prepareFor; after the bounded wait it switches anyway and says it is still loading", async () => {
    const order = [];
    const toasts = [];
    const engine = { manifest: { plan: { format: { id: "wide" }, scenes: [], layers: [], audio: [] }, revision: "r1" }, clock: { time: () => 3 }, range: { from: 0, to: 10 },
      prepareFor: async () => { order.push("prepare"); return { ready: false, ms: 20000, missing: 1 }; },
      swapPlan: async (m, o) => { order.push(["swap", o]); engine.manifest = m; return { kept: 0, dropped: 0 }; }, state: () => ({}) };
    const chrome = { range: null, renderScenes() {}, update() {}, toast: t => toasts.push(t), setStatus() {} };
    const host = Object.assign(Object.create(PreviewHost.prototype), { engine, chrome, onApplied: async () => {}, showError() {}, follower: null, log: null });
    const next = { plan: { format: { id: "wide" }, scenes: [], layers: [], audio: [] }, revision: "r2" };
    const r = await host.apply(next);
    expect(order).toEqual(["prepare", ["swap", { late: true }]]);
    expect(r.prepared.ready).toBe(false);
    expect(toasts.at(-1)).toMatch(/still loading$/);
  });

  test("while the switch waited too long, the stall names the update: \"Loading the update 40%\"", () => {
    const shown = { hidden: true, text: "" };
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      plan: { layers: [] }, clock: { playing: true, time: () => 5 }, t: 5, clips: new Map([["v", { kind: "media", layer: { media: "m/a.mp4" } }]]),
      manifest: { media: { "m/a.mp4": "proxies/a.mp4" } }, blocked: { list: [{ clip: "v", why: "file" }] }, lateUpdate: "r2",
      loader: { progress: () => ({ fraction: 0.4 }) },
      loadingEl: { set hidden(v) { shown.hidden = v; }, get hidden() { return shown.hidden; }, querySelector: () => ({ set textContent(v) { shown.text = v; } }) },
    });
    e.loadingEl.hidden = false;
    e.updateLoading();
    expect(shown.text).toBe("Loading the update 40%");
    e.lateUpdate = null;
    e.updateLoading();
    expect(shown.text).toBe("Loading 40%");
  });
});

describe("no repeated frames: a missing file is a clean wait at the exact frame", () => {
  test("a visible layer whose file is not in the store waits (\"file\"), whatever its element reports", () => {
    const v = { src: "blob:x", currentSrc: "blob:x", readyState: 4, seeking: false, currentTime: 3 };
    expect(layerBlocker({ kind: "media", mediaKind: "video", rec: {}, v, target: 3, playing: true, fps: 30, missing: true })).toBe("file");
    expect(layerBlocker({ kind: "media", mediaKind: "video", rec: {}, v, target: 3, playing: true, fps: 30, cached: true })).toBe(null);
  });

  test("drift: a video ahead of the clock waits on its frame; it is never seeked back by less than a second", () => {
    expect(driftAction(0.01)).toBe("ok");
    expect(driftAction(-0.1)).toBe("nudge");
    expect(driftAction(0.4)).toBe("wait");   // the old engine hard-seeked here: the same frames again
    expect(driftAction(0.99)).toBe("wait");
    expect(driftAction(-0.4)).toBe("seek");  // behind: forward to its frame
    expect(driftAction(3)).toBe("seek");     // far off (a jump): to its frame
    expect(stallAction({ ahead: 0.2, visible: true })).toBe("hold");
    expect(stallAction({ ahead: 0.2, visible: false })).toBe("seek");
    expect(stallAction({ ahead: -0.2, visible: true })).toBe("seek");
  });

  test("syncVideo while playing never seeks a video that is a little ahead: it pauses it until the clock catches up", () => {
    const seeks = [];
    const v = { currentTime: 5.5, paused: false, readyState: 4, playbackRate: 1, pause() { this.paused = true; }, play: async () => {} };
    const e = Object.assign(Object.create(PreviewEngine.prototype), { stats: { maxOffsetMs: 0, backSeeks: 0 }, plan: { fps: 30 }, clock: { rate: 1 } });
    e.hardSeek = (rec, t) => seeks.push(t);
    e.syncVideo({ el: v, seeking: false }, 5.1, true);
    expect(seeks).toEqual([]);
    expect(v.paused).toBe(true);
  });

  test("a stall that lasts never gives a media layer up (shown as it is, which replayed frames); only a page that never draws is", () => {
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    try {
      const recs = { v: { kind: "media", layer: { clipId: "v" } }, o: { kind: "overlay", layer: { clipId: "o" } } };
      let held = null;
      const e = Object.assign(Object.create(PreviewEngine.prototype), {
        clock: { playing: true, time: () => 7, set: t => { held = t; } }, range: { from: 0, to: 60 }, loop: null, shownT: 6.9, stats: {}, log: { warn() {} },
        clips: new Map(Object.entries(recs)), blocked: { since: performance.now() - 20_000, list: [{ clip: "v", why: "file" }, { clip: "o", why: "page" }] },
        render() { return false; }, stateAt: () => ({ layers: [] }), collectQuality() {}, emitThrottled() {}, reloadElement() {}, mix: null,
      });
      e.tick();
      expect(recs.v.giveUp).toBeUndefined();  // still waited for: its file is being fetched
      expect(recs.o.giveUp).toBe(true);
      expect(held).toBe(6.9);                 // the clock holds at the frame on screen
      expect(e.stalled).toBe(true);
      expect(e.stallHold).toBe(true);         // pictures on screen keep their frame while it waits
    } finally { globalThis.requestAnimationFrame = realRaf; }
  });

  test("a loop goes on playing after it jumped back: the next frame is asked for, and a sound that ended starts again", () => {
    const realRaf = globalThis.requestAnimationFrame, realCancel = globalThis.cancelAnimationFrame;
    let frames = 0, started = 0;
    globalThis.requestAnimationFrame = () => ++frames;
    globalThis.cancelAnimationFrame = () => {};
    try {
      let now = 9;
      const e = Object.assign(Object.create(PreviewEngine.prototype), {
        clock: { playing: true, rate: 1, time: () => now, set: t => { now = t; }, play() {} }, range: { from: 0, to: 60 }, loop: { from: 4, to: 9 }, plan: { fps: 30 },
        stats: {}, log: { warn() {} }, clips: new Map(), render() { return true; }, emit() {}, collectQuality() {}, emitThrottled() {},
        mix: { paused: true, currentTime: 9, play: async () => { started++; } },
      });
      e.tick();
      expect(now).toBe(4);
      expect(frames).toBe(1);
      expect(started).toBe(1);
    } finally { globalThis.requestAnimationFrame = realRaf; globalThis.cancelAnimationFrame = realCancel; }
  });

  test("a seek while the preview waits is kept: the clock holds on the frame asked for, never back on the one before", () => {
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    try {
      let held = null;
      const e = Object.assign(Object.create(PreviewEngine.prototype), {
        clock: { playing: true, time: () => 250, set: t => { held = t; } }, range: { from: 0, to: 300 }, loop: null, shownT: 150.2, seekTarget: 250, stats: {}, log: { warn() {} },
        clips: new Map(), blocked: { since: performance.now(), list: [{ clip: "v25", why: "file" }] },
        render() { return false; }, collectQuality() {}, emitThrottled() {}, mix: null,
      });
      e.tick();
      expect(held).toBe(250); // the old engine set it back to 150.2: the viewer's jump was undone while it loaded
    } finally { globalThis.requestAnimationFrame = realRaf; }
  });

  test("a stall after a long task holds the clock where the picture is, not on the older committed frame (no seek back)", () => {
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    try {
      // committed 262.1; the page was busy 1.3 s while the take (from 260 s) played on to 3.37 s; its neighbour stalls
      const v = { tagName: "VIDEO", currentTime: 3.37, seeking: false, readyState: 4 };
      const held = [];
      const e = Object.assign(Object.create(PreviewEngine.prototype), {
        clock: { playing: true, time: () => 263.4, set: t => held.push(t) }, range: { from: 0, to: 300 }, loop: null, shownT: 262.1, stats: {}, log: { warn() {} },
        plan: { fps: 30 }, clips: new Map([["v26", { kind: "media", ready: true, el: v, layer: { clipId: "v26" } }]]),
        stateAt: () => ({ layers: [{ clipId: "v26", sourceTime: 3.4 }] }), videoOf: r => r.el,
        blocked: { since: performance.now(), list: [{ clip: "s1", why: "data" }] },
        render() { return false; }, collectQuality() {}, emitThrottled() {}, mix: null,
      });
      e.tick();
      expect(held[0]).toBeCloseTo(263.37, 2); // the old engine held 262.1: 1.3 s of picture shown again
      // the page busy again for 2 s: the next tick still asks for the held frame, never the clock's 265.4 (a seek
      // ahead, then back to the hold, which showed frames twice)
      const asked = [];
      e.clock.time = () => 265.4;
      e.render = t => { asked.push(t); return false; };
      e.tick();
      expect(asked[0]).toBeCloseTo(263.37, 2);
      // a picture that is seeking (its data ran out) still shows the frame its decoder last presented: held there
      v.seeking = true; v.currentTime = 9;
      e.stalled = false; e.stallAt = null; held.length = 0;
      e.presented = new WeakMap([[v, 3.2]]);
      e.render = () => false;
      e.clock.time = () => 263.4;
      e.tick();
      expect(held[0]).toBeCloseTo(263.2, 2);
    } finally { globalThis.requestAnimationFrame = realRaf; }
  });

  test("on resume, a picture that kept its frame ahead moves the clock up to it (no frame shown twice), and the sound follows", () => {
    let now = 10;
    const v = { tagName: "VIDEO", currentTime: 10.3, seeking: false };
    const synced = [];
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      clock: { playing: true, time: () => now, set: t => { now = t; } }, range: { from: 0, to: 60 }, plan: { fps: 30 },
      clips: new Map([["v", { kind: "media", layer: { clipId: "v" }, el: v }]]),
      stateAt: t => ({ layers: [{ clipId: "v", sourceTime: t }] }), syncApproximate: t => synced.push(t),
    });
    expect(e.catchUp()).toBeCloseTo(0.3, 5);
    expect(now).toBeCloseTo(10.3, 5);
    expect(synced.length).toBe(1);
  });
});

describe("the server answers text compressed and media as bytes", () => {
  test("brotli or gzip by Accept-Encoding, for text only", async () => {
    expect(pickEncoding("gzip, deflate, br")).toBe("br");
    expect(pickEncoding("gzip")).toBe("gzip");
    expect(pickEncoding("br;q=0, gzip")).toBe("gzip");
    expect(pickEncoding("")).toBe(null);
    expect(compressible("application/json")).toBe(true);
    expect(compressible("video/mp4")).toBe(false);
    const big = Buffer.from(JSON.stringify({ plan: Array.from({ length: 500 }, (_, i) => ({ clipId: `c${i}`, at: i })) }));
    const h = { "Content-Type": "application/json" };
    const out = await encodeBody({ headers: { "accept-encoding": "br" } }, h, big);
    expect(h["Content-Encoding"]).toBe("br");
    expect(out.length).toBeLessThan(big.length / 4);
    const hv = { "Content-Type": "video/mp4" };
    expect(await encodeBody({ headers: { "accept-encoding": "br" } }, hv, big)).toBe(big);
    expect(hv["Content-Encoding"]).toBeUndefined();
  });
});

describe("settled means every layer shows the seek's frame, captions included (parity 2026-12-11)", () => {
  // two caption pages: line 1 over 0.87-6.27 s, line 2 over 7.87-13.23 s; the player paused, seeking 6.2 -> 7.6 -> 9.0
  const spans = { c1: [0.87, 6.27], c2: [7.87, 13.23] };
  function engineWith() {
    const page = id => ({ kind: "overlay", layer: { clipId: id, at: spans[id][0] }, el: { style: { opacity: "0" }, contentWindow: {} }, ready: true, shown: null, want: null, pending: null });
    const recs = { c1: page("c1"), c2: page("c2") };
    const posted = [];
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      plan: { fps: 30 }, clips: new Map(Object.entries(recs)), seq: 0, retired: [], decoders: new Map(), log: { warn() {} },
      clock: { playing: false, time: () => e.t }, pages: new Map(),
      stateAt: t => ({ layers: Object.entries(spans).filter(([, [a, b]]) => t >= a && t < b).map(([id, [a]]) => ({ clipId: id, local: +(t - a).toFixed(3) })) }),
      updateLoading() {}, emit() {}, pumpOverlay(rec) { if (!rec.pending && rec.want !== null && rec.want !== rec.shown) { rec.pending = { id: ++e.seq, t: rec.want }; posted.push(rec); } },
    });
    // a render like the engine's: every page is asked for its local time, visible ones shown once they have drawn
    e.render = t => { e.t = t; const on = new Map(e.stateAt(t).layers.map(l => [l.clipId, l])); for (const r of e.clips.values()) e.applyOverlay(r, on.get(r.layer.clipId)?.local ?? 0, on.has(r.layer.clipId)); return true; };
    // each page answers its seek a little later, as a real page does after drawing
    const answer = () => { for (const r of posted.splice(0)) setTimeout(() => e.message({ data: { studioPreview: 1, id: r.pending.id }, source: r.el.contentWindow }), 15); };
    e.pages.set(recs.c1.el.contentWindow, recs.c1); e.pages.set(recs.c2.el.contentWindow, recs.c2);
    return { e, recs, answer };
  }

  test("at each seek: the page asked for is drawn and shown, the caption that ended is hidden", async () => {
    const { e, recs, answer } = engineWith();
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = fn => setTimeout(fn, 1);
    try {
      for (const [t, want] of [[6.2, { c1: "1", c2: "0" }], [7.6, { c1: "0", c2: "0" }], [9.0, { c1: "0", c2: "1" }]]) {
        e.render(t); answer();
        const timer = setInterval(answer, 5);
        expect(await e.settled({ timeoutMs: 2000 })).toBe(true);
        clearInterval(timer);
        expect({ c1: recs.c1.el.style.opacity, c2: recs.c2.el.style.opacity }).toEqual(want);
        if (want.c2 === "1") expect(recs.c2.shown).toBe(recs.c2.want);
      }
    } finally { globalThis.requestAnimationFrame = realRaf; }
  });

  test("a page still on its previous frame, or a caption that ended but still shows, is not settled", () => {
    const { e, recs } = engineWith();
    e.t = 9.0;
    recs.c2.want = 1.13; recs.c2.shown = 0; recs.c2.el.style.opacity = "1";     // visible, showing the frame before
    recs.c1.want = 0; recs.c1.shown = 0; recs.c1.el.style.opacity = "0";
    expect(e.unsettled().map(r => r.layer.clipId)).toEqual(["c2"]);
    recs.c2.shown = 1.13;
    recs.c1.el.style.opacity = "1";                                             // line 1 left on screen at 9 s
    expect(e.unsettled().map(r => r.layer.clipId)).toEqual(["c1"]);
    recs.c1.el.style.opacity = "0";
    expect(e.unsettled()).toEqual([]);
  });
});

describe("a file the browser cannot decode never wedges the preview", () => {
  function engineFor(src, { hd = false } = {}) {
    const el = { isConnected: true, dataset: {}, error: { code: 3 }, srcs: [], set src(v) { this.srcs.push(v); }, load() {} };
    const rec = { kind: "media", el, layer: { clipId: "v1", media: "m1" } };
    const calls = { refetch: [], swap: 0, seeks: 0 };
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      plan: { fps: 30 }, clips: new Map([["v1", rec]]), decoders: new Map(), stats: {}, log: { warn() {} }, clock: { time: () => 3 },
      raw: { qualities: { "1080p": hd ? { m1: src } : {} } }, hdUsable: new Set(hd ? [src] : []),
      stateAt: () => ({ layers: [{ clipId: "v1", sourceTime: 3 }] }), hardSeek() { calls.seeks++; }, updateLoading() {},
      mediaSrc: u => `blob:${u}`, url: u => `http://x/${u}`,
      loader: { refetch: async u => { calls.refetch.push(u); return true; } },
      swapPlan: async () => { calls.swap++; },
    });
    return { e, el, rec, calls };
  }
  const wait = ms => new Promise(r => setTimeout(r, ms));

  test("540p: reload, then a fresh copy from the server, then the network, then shown as it is", async () => {
    const { e, el, rec, calls } = engineFor("proxies/a-540.mp4");
    e.retryMedia(el, rec.layer, "proxies/a-540.mp4"); await wait(600);
    expect(el.srcs).toEqual(["blob:proxies/a-540.mp4"]);
    e.retryMedia(el, rec.layer, "proxies/a-540.mp4"); await wait(10);
    expect(calls.refetch).toEqual(["proxies/a-540.mp4"]);       // the stored copy is dropped and fetched again
    expect(el.srcs.at(-1)).toBe("blob:proxies/a-540.mp4");
    e.retryMedia(el, rec.layer, "proxies/a-540.mp4"); await wait(600);
    expect(el.srcs.at(-1)).toBe("http://x/proxies/a-540.mp4"); // past the store altogether
    expect(rec.giveUp).toBeUndefined();
    e.retryMedia(el, rec.layer, "proxies/a-540.mp4");
    expect(rec.giveUp).toBe(true);                               // the old engine reloaded the same blob 5 times
    expect(e.stats.mediaErrors.map(x => x.step)).toEqual([1, 2, 3, 4]);
  });

  test("1080p: after a fresh copy still fails, the take plays its 540p file and the 1080p one is not taken up again", async () => {
    const { e, el, rec, calls } = engineFor("proxies/a-1080.mp4", { hd: true });
    e.retryMedia(el, rec.layer, "proxies/a-1080.mp4"); await wait(600);
    e.retryMedia(el, rec.layer, "proxies/a-1080.mp4"); await wait(10);
    e.retryMedia(el, rec.layer, "proxies/a-1080.mp4"); await wait(10);
    expect(calls.swap).toBe(1);
    expect(e.hdUsable.has("proxies/a-1080.mp4")).toBe(false);
    expect(e.hdBroken.has("proxies/a-1080.mp4")).toBe(true);
    e.loader.available = () => true; e.hdMade = () => true; e.quality = "540p";
    expect(await e.adoptHd()).toBe(false);
  });
});

describe("nothing the browser or server does wedges loading (test laptop s09d, 2026-12-11)", () => {
  test("a file the server does not have (404) never holds Play: its element is left to load it, and falls back", async () => {
    const store = await new MemoryStore().open();
    const loader = new PreviewLoader({ store, url: u => `http://x/${u}`, fetch: async u => (u.includes("t1-") ? new Response("no", { status: 404 }) : file()) });
    await loader.setPlan(film(2));
    // the old loader retried a 404 for ever and need() never resolved: Play stayed on "Loading"
    expect(await loader.need(["proxies/t0-540.mp4", "proxies/t1-540.mp4"], { timeoutMs: 3000 })).toBe(true);
    expect(loader.isGone("proxies/t1-540.mp4")).toBe(true);
    expect(loader.srcFor("proxies/t1-540.mp4")).toBe("http://x/proxies/t1-540.mp4"); // the element's own retries take over
    expect(loader.srcFor("proxies/t0-540.mp4")).toMatch(/^blob:/);
    loader.stop();
  });

  test("a stored file the browser will not open again is fetched again, never left 'stored' but unplayable", async () => {
    const store = await new MemoryStore().open();
    await store.put("proxies/t0-540.mp4", new Blob([new Uint8Array(4)]));
    store.urlsFor = async () => { throw new Error("UnknownError: blob not readable"); };
    let fetched = 0;
    const loader = new PreviewLoader({ store, url: u => u, fetch: async () => { fetched++; return file(); } });
    await loader.setPlan(film(1));
    expect(await loader.need(["proxies/t0-540.mp4"], { timeoutMs: 3000 })).toBe(true);
    expect(fetched).toBeGreaterThan(0);
    expect(loader.available("proxies/t0-540.mp4")).toBe(true);
    loader.stop();
  });

  test("the store opens even when persist() never answers, and falls back to memory when IndexedDB never opens", async () => {
    const never = new Promise(() => {});
    const fakeIdb = () => {
      const meta = { getAll: () => { const r = {}; queueMicrotask(() => { r.result = []; r.onsuccess?.(); }); return r; } };
      const db = { objectStoreNames: { contains: () => true }, transaction: () => ({ objectStore: () => meta }), close() {} };
      return { open: () => { const r = {}; queueMicrotask(() => { r.result = db; r.onsuccess?.(); }); return r; } };
    };
    const nav = { storage: { persist: () => never, estimate: () => never } };
    const s = await new MediaStore({ idb: fakeIdb(), nav }).open(); // the old open() awaited persist() for ever
    expect(s.kind).toBe("indexeddb");
    const stuck = { open: () => ({}) };                                // never succeeds nor fails
    const t0 = performance.now();
    const m = await openStore({ idb: stuck, nav });
    expect(m.kind).not.toBe("indexeddb");
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe("a picture a page also uses plays from the store, never from src=\"null\" (test laptop s09d, 2026-12-11)", () => {
  // the launch background is a media layer and a file a title page draws on
  const withPageUse = () => { const m = film(1); m.overlays = { o1: { url: "compositions/o1.html" } }; m.pageFiles = { o1: ["proxies/t0-540.mp4"] }; m.plan.layers.push({ clipId: "o1", type: "overlay", at: 0, duration: 10 }); return m; };

  test("it is media: fetched into the store and given a blob: URL", async () => {
    expect(wantsOf(withPageUse()).find(w => w.url === "proxies/t0-540.mp4").kind).toBe("media"); // was "page"
    const store = await new MemoryStore().open();
    const loader = new PreviewLoader({ store, url: u => `http://x/${u}`, fetch: async () => file() });
    await loader.setPlan(withPageUse());
    expect(await loader.need(["proxies/t0-540.mp4", "compositions/o1.html"], { timeoutMs: 3000 })).toBe(true);
    expect(loader.srcFor("proxies/t0-540.mp4")).toMatch(/^blob:/); // the old loader answered null: the img got src="null"
    // a page file the loader only warmed is played from its network URL, never null
    expect(loader.srcFor("compositions/o1.html")).toBe("http://x/compositions/o1.html");
    loader.stop();
  });

  test("an element never gets a null URL, and a picture that fails climbs the fallback steps instead of waiting for ever", async () => {
    const loader = { srcFor: () => null, done: () => true, refetch: async () => true };
    const el = { tagName: "IMG", isConnected: true, dataset: {}, srcs: [], set src(v) { this.srcs.push(v); }, getAttribute: () => "x" };
    const rec = { kind: "media", el, layer: { clipId: "bg", mediaKind: "image", media: "m/bg.png" }, ready: false };
    const e = Object.assign(Object.create(PreviewEngine.prototype), {
      plan: { fps: 30 }, clips: new Map([["bg", rec]]), decoders: new Map(), stats: {}, log: { warn() {} }, clock: { time: () => 0 }, raw: {},
      loader, baseUrl: "http://x/l/", stateAt: () => ({ layers: [] }), hardSeek() { throw new Error("a picture is never seeked"); }, updateLoading() {},
    });
    expect(e.mediaSrc("proxies/bg.png")).toBe("http://x/l/proxies/bg.png"); // the old engine returned null here
    for (let i = 0; i < 4; i++) { e.retryMedia(el, rec.layer, "proxies/bg.png"); await new Promise(r => setTimeout(r, i === 0 ? 600 : 650)); }
    expect(el.srcs.every(u => u && u !== "null")).toBe(true);
    expect(rec.giveUp).toBe(true);
    expect(layerBlocker({ kind: "media", mediaKind: "image", rec, playing: true })).toBe(null); // never holds the film
  });
});

// subs-launch-dry1 (2026-12-12, the hand was not writing): the overlay frame got its page before it was placed,
// so a page served at once (cached) ran its script in a 0x0 viewport; handwriting measures its lines with getBBox
// then, got widths of 0 and wrote nothing, the hand scribbling at the frame's left edge (Chrome). The renderer sizes
// its window before loading, so the film was right and only the preview was wrong.
describe("an overlay page loads only in a placed, laid-out frame", () => {
  test("mountOverlay attaches the frame and reads its layout before giving it its page", () => {
    const events = [], prevDoc = globalThis.document;
    const stage = { children: [], append(n) { n.attached = true; events.push("append"); this.children.push(n); } };
    globalThis.document = { createElement: () => {
      const f = { style: {}, dataset: {}, attached: false, laidOut: false, setAttribute() {}, addEventListener() {},
        getBoundingClientRect() { if (this.attached) this.laidOut = true; events.push("layout"); return { width: 1920, height: 1080 }; },
        get offsetWidth() { return this.getBoundingClientRect().width; } };
      Object.defineProperty(f, "src", { set(v) { events.push({ src: v, attached: f.attached, laidOut: f.laidOut }); f._src = v; }, get() { return f._src; } });
      return f;
    } };
    try {
      const e = Object.assign(Object.create(PreviewEngine.prototype), { stage, clips: new Map(), pages: new Map(),
        plan: { format: { width: 1920, height: 1080 } }, manifest: { overlays: { title: { url: "compositions/ov-title.html" } } },
        url: u => `http://x/l/${u}`, log: { warn() {} } });
      const rec = e.mountOverlay({ clipId: "title", type: "overlay" }, 3);
      const set = events.find(x => x.src);
      expect(set).toMatchObject({ src: "http://x/l/compositions/ov-title.html", attached: true, laidOut: true });
      expect(events.indexOf("append")).toBeLessThan(events.indexOf(set));
      expect(rec.el.style).toMatchObject({ width: "1920px", height: "1080px" });
    } finally { globalThis.document = prevDoc; }
  });
});
