// 1080p never stalls ("At 1080p, I think the preview is not pre-downloading and the video gets
// stuck"). The cause: a remembered 1080p was put back only after the 540p preload, and setQuality pointed every take
// at its 1080p proxy at once, made or not: the elements asked for files the server answered 503 "being made" for, the
// render gate held the frame ("Buffering…") and gave up after 8 s; the server made 1080p only for the file a request
// named, never ahead of the playhead. These pin the rules: a take plays its 1080p proxy only once that file is made
// and in the browser, else its 540p one (no stall); a remembered 1080p is the first preload's; once a viewer picks
// 1080p the server makes the cut's 1080p proxies one at a time from the playhead, as background encodes.
import { test, expect, describe } from "bun:test";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { PreviewEngine, withQuality, preloadPlan, takesFrom } from "../src/client/preview/PreviewEngine.js";
import { PreviewLive } from "../src/server/services/PreviewLive.js";
import { OfflineRenderer } from "../src/server/render/OfflineRenderer.js";
import { PreviewHost } from "../src/client/preview/PreviewHost.js";
import { PreviewLoader } from "../src/client/preview/PreviewLoader.js";
import { MemoryStore } from "../src/client/preview/MediaStore.js";

const layer = (clipId, media, at, duration = 10) => ({ clipId, type: "media", mediaKind: "video", media, at, duration, in: 0 });
/** A live manifest: three takes; take a's 1080p proxy is made (its size is known), b's and c's are not. */
const live = () => ({
  live: true, planKey: "k", revision: "r1", tier: "final", quality: "540p", range: { from: 0, to: 60 },
  plan: { fps: 30, duration: 60, format: { id: "wide" }, layers: [layer("a", "t/a.mp4", 0), layer("b", "t/b.mp4", 10), layer("c", "t/c.mp4", 40)], audio: [] },
  media: { "t/a.mp4": "proxies/a-p540.mp4", "t/b.mp4": "proxies/b-p540.mp4", "t/c.mp4": "proxies/c-p540.mp4" },
  qualities: { "1080p": { "t/a.mp4": "proxies/a-p1080.mp4", "t/b.mp4": "proxies/b-p1080.mp4", "t/c.mp4": "proxies/c-p1080.mp4" } },
  sizes: { "proxies/a-p540.mp4": 1e6, "proxies/b-p540.mp4": 1e6, "proxies/c-p540.mp4": 1e6, "proxies/a-p1080.mp4": 4e6 },
  overlays: {}, audio: { sources: {} },
});

/** A store fetch: a whole file of `bytes` (a Response, as the loader reads it). */
const file = (bytes = 16) => new Response(new Uint8Array(bytes), { status: 200, headers: { "Content-Length": String(bytes), "Content-Type": "video/mp4" } });

/** A real engine without a DOM: rendering is stubbed; swapPlan, the quality logic and the loader/store are the real ones. */
async function engine(m = live(), { t = 2, playing = false, mounted = [], fetch = async () => file(), stored = [] } = {}) {
  let now = t;
  const store = await new MemoryStore().open();
  for (const id of stored) await store.put(id, new Blob([new Uint8Array(8)]));
  const e = Object.assign(Object.create(PreviewEngine.prototype), {
    baseUrl: "http://studio.test/l/", raw: m, quality: "540p", manifest: withQuality(m, "540p"), plan: m.plan, range: m.range,
    sounds: new Map(), stats: {}, listeners: new Set(), log: { warn() {}, debug() {}, info() {}, error() {} },
    clock: { playing, time: () => now, set: x => { now = x; }, rate: 1 }, qualityPollMs: 1, store, hdUsable: new Set(),
    render() {}, emit() {}, settled: async () => true, buildAudio() {}, updateLoading() {},
  });
  e.url = rel => new URL(rel, e.baseUrl).href;
  e.loader = new PreviewLoader({ store, url: e.url, fetch, onAvailable: (url, want) => e.fileArrived(url, want) });
  await e.loader.setPlan(m, { quality: "540p" });
  e.clips = new Map(mounted.map(id => [id, { kind: "media", layer: m.plan.layers.find(l => l.clipId === id), box: { style: {} }, el: { style: {} } }]));
  e.unmount = id => e.clips.delete(id);
  return e;
}
const until = async ok => { for (let i = 0; i < 300 && !ok(); i++) await new Promise(r => setTimeout(r, 2)); };

describe("the engine at 1080p", () => {
  test("switching to 1080p never points a take at a 1080p file that is not made and in the store: each stays on 540p", async () => {
    const fetched = [];
    const e = await engine(live(), { fetch: async url => { fetched.push(url); return new Promise(() => {}); } }); // nothing ever arrives
    await e.setQuality("1080p");
    expect(e.quality).toBe("1080p");
    // b's and c's 1080p proxies are not made (503 "being made"); a's is made but not in yet: none is played into
    expect(e.manifest.media).toEqual({ "t/a.mp4": "proxies/a-p540.mp4", "t/b.mp4": "proxies/b-p540.mp4", "t/c.mp4": "proxies/c-p540.mp4" });
    // the preload gate follows what plays (the 540p files); the loader never asks for a 1080p file that is not made
    expect(preloadPlan(e.manifest).map(f => f.url)).toEqual(["proxies/a-p540.mp4", "proxies/b-p540.mp4", "proxies/c-p540.mp4"]);
    expect(fetched.some(u => /[bc]-p1080/.test(u))).toBe(false);
    e.quality = "540p"; e.loader.stop(); // stop the background pump this test started
  });

  test("a 1080p file already in the store is played at once when switching", async () => {
    const e = await engine(live(), { stored: ["url:http://studio.test/l/proxies/a-p1080.mp4"], fetch: () => new Promise(() => {}) });
    await e.setQuality("1080p");
    expect(e.manifest.media["t/a.mp4"]).toBe("proxies/a-p1080.mp4");
    expect(e.manifest.media["t/b.mp4"]).toBe("proxies/b-p540.mp4");
    e.quality = "540p"; e.loader.stop();
  });

  test("a remembered 1080p is the first load's: the opening plays 1080p where its file is in the store already, 540p where not", async () => {
    const m = live();
    const store = await new MemoryStore().open();
    await store.put("url:http://studio.test/l/proxies/a-p1080.mp4", new Blob([new Uint8Array(8)])); // no ids in this manifest: named by its url
    const e = Object.assign(Object.create(PreviewEngine.prototype), { baseUrl: "http://studio.test/l/", clock: { set() {}, time: () => 0, rate: 1 }, log: { warn() {}, debug() {}, info() {} }, store });
    e.fetchJson = async () => m;
    let preloaded = null;
    Object.assign(e, { buildStage() {}, buildAudio() { this.audioMode = "live"; }, fit() {}, seek: async () => 0, pumpQuality() {}, startPreload() { preloaded = preloadPlan(this.manifest).map(f => f.url); } });
    const saved = { window: globalThis.window, ResizeObserver: globalThis.ResizeObserver, fetch: globalThis.fetch };
    globalThis.window = { addEventListener() {} };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    globalThis.fetch = () => new Promise(() => {});
    try { await e.load({ quality: "1080p" }); } finally { Object.assign(globalThis, saved); }
    expect(e.quality).toBe("1080p");
    expect(preloaded).toEqual(["proxies/a-p1080.mp4", "proxies/b-p540.mp4", "proxies/c-p540.mp4"]);
    expect(e.qualityNote()).toBe("1080p · preparing 1 of 3");
    e.loader.stop();
  });

  test("the page asks for the remembered quality before loading (PreviewHost.rememberedQuality), the link page and Studio alike", async () => {
    const store = new Map([["studio-preview-prefs:/l/", JSON.stringify({ quality: "1080p" })]]);
    expect(PreviewHost.rememberedQuality("/l/", { getItem: k => store.get(k) ?? null })).toBe("1080p");
    expect(PreviewHost.rememberedQuality("/other/", { getItem: k => store.get(k) ?? null })).toBe(null);
    const page = await Bun.file(new URL("../src/client/preview/PreviewPage.js", import.meta.url)).text();
    expect(page).toMatch(/engine\.load\(\{ quality: PreviewHost\.rememberedQuality\(/);
    const app = await Bun.file(new URL("../src/client/tabs/ProjectTab.js", import.meta.url)).text(); // each tab owns its preview (UI spec §1)
    expect(app).toMatch(/this\.preview\.load\(\{ quality: PreviewHost\.rememberedQuality\(/);
  });

  test("upgraded in place as each 1080p proxy is made: the server is told the playhead, the loader fetches what is made, a take on screen while playing keeps its 540p element", async () => {
    const m = live();
    const fetched = [];
    const e = await engine(m, { t: 12, playing: true, mounted: ["b"], fetch: async url => { fetched.push(url); return file(); } });
    const asked = [];
    let made = { "proxies/a-p1080.mp4": 4e6 };
    e.fetchJson = async url => { asked.push(url); return { quality: "1080p", total: 3, made }; };
    await e.setQuality("1080p");
    await until(() => e.manifest.media["t/a.mp4"] === "proxies/a-p1080.mp4");
    // the server was told the playhead; a (made) was fetched and adopted; b and c are not made yet: never asked for
    expect(asked[0]).toBe("http://studio.test/l/quality/1080p/12.0.json");
    expect(fetched).toContain("http://studio.test/l/proxies/a-p1080.mp4");
    expect(fetched.some(u => /[bc]-p1080/.test(u))).toBe(false);
    expect(e.manifest.media["t/b.mp4"]).toBe("proxies/b-p540.mp4");
    expect(e.qualityNote()).toBe("1080p · preparing 1 of 3");
    // b and c get made: the loader fetches them; b is on screen while playing, so it waits
    made = { ...made, "proxies/b-p1080.mp4": 4e6, "proxies/c-p1080.mp4": 4e6 };
    await until(() => e.manifest.media["t/c.mp4"] === "proxies/c-p1080.mp4");
    expect(e.manifest.media["t/b.mp4"]).toBe("proxies/b-p540.mp4"); // on screen, playing: no swap mid-clip
    expect(e.qualityNote()).toBe("1080p · preparing 2 of 3");
    // once b is off screen (or the preview pauses), it plays 1080p too, and the pump ends
    e.clips.delete("b");
    await until(() => e.manifest.media["t/b.mp4"] === "proxies/b-p1080.mp4");
    await e.qualityPump;
    expect(e.qualityNote()).toBe(null);
    expect(fetched.filter(u => /p1080/.test(u)).length).toBe(3); // each 1080p file fetched once
    e.loader.stop();
  });
});

describe("the server prepares 1080p for the whole cut", () => {
  test("takes in the order the playhead reaches them: on screen and next first, the ones before it last", () => {
    const plan = live().plan;
    expect(takesFrom(plan, new Set(["t/a.mp4", "t/b.mp4", "t/c.mp4"]), 0)).toEqual(["t/a.mp4", "t/b.mp4", "t/c.mp4"]);
    expect(takesFrom(plan, new Set(["t/a.mp4", "t/b.mp4", "t/c.mp4"]), 15)).toEqual(["t/b.mp4", "t/c.mp4", "t/a.mp4"]);
    expect(takesFrom(plan, new Set(["t/a.mp4", "t/c.mp4"]), 15)).toEqual(["t/c.mp4", "t/a.mp4"]);
  });

  test("a page at 1080p asks quality/1080p/<t>.json: the missing proxies are made one at a time from the playhead, and the answer says which are made", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "q1080-"));
    for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) await writeFile(path.join(dir, f), "{}");
    await mkdir(path.join(dir, "compositions"));
    const m = live();
    const order = [];
    let running = 0, most = 0;
    const serve = new Map();
    for (const [rel, url] of Object.entries(m.qualities["1080p"])) {
      const file = path.join(dir, path.basename(url));
      serve.set(url, { file, make: async () => { order.push(rel); running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, 5)); await writeFile(file, "v"); running--; } });
    }
    await writeFile(serve.get("proxies/a-p1080.mp4").file, "v"); // a is made already
    const live1 = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({ doc: { resolveMedia: r => path.join(dir, r) } }) });
    live1.manifest = async () => ({ manifest: { ...m, pending: [] }, serve });
    const spec = { project: "p" };
    const first = await live1.resolve(spec, "quality/1080p/15.json");
    expect(first.cache).toBe("no-store");
    expect(first.json.total).toBe(3);
    expect(Object.keys(first.json.made)).toEqual(["proxies/a-p1080.mp4"]);
    await live1.fills.get("p||final|1080p").running;
    expect(order).toEqual(["t/b.mp4", "t/c.mp4"]); // from the playhead at 15 s: b (on screen) then c
    expect(most).toBe(1);                          // one encode at a time from the fill
    const after = await live1.resolve(spec, "quality/1080p/15.json");
    expect(Object.keys(after.json.made).sort()).toEqual(["proxies/a-p1080.mp4", "proxies/b-p1080.mp4", "proxies/c-p1080.mp4"]);
    expect(await live1.resolve(spec, "quality/4k/1.json")).toBe(null);
  });

  test("the fill stops when no page has asked for a while", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "q1080-idle-"));
    for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) await writeFile(path.join(dir, f), "{}");
    await mkdir(path.join(dir, "compositions"));
    let clock = 0;
    const m = live();
    const made = [];
    const serve = new Map(Object.entries(m.qualities["1080p"]).map(([rel, url]) => [url, { file: path.join(dir, path.basename(url)), make: async () => { made.push(rel); clock += 120_000; await writeFile(path.join(dir, path.basename(url)), "v"); } }]));
    const l = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({ doc: { resolveMedia: r => path.join(dir, r) } }), now: () => clock });
    l.manifest = async () => ({ manifest: { ...m, pending: [] }, serve });
    await l.resolve({ project: "p" }, "quality/1080p/0.json");
    await l.fills.get("p||final|1080p").running;
    expect(made).toEqual(["t/a.mp4"]); // the page stopped asking (2 min passed): nothing more is made
  });

  test("proxy fills are background encodes (they yield to foreground ones), and two encodes started in one millisecond get their own units", () => {
    const r = new OfflineRenderer({ isolate: true });
    const realNow = Date.now;
    Date.now = () => 1_765_000_000_000;
    try {
      const a = r.encodeCommand(["-i", "x"]).unit, b = r.encodeCommand(["-i", "y"]).unit;
      expect(a).not.toBe(b); // a test laptop, 2026-12-11: "Unit appmage-studio-encode-… was already loaded" failed proxies
    } finally { Date.now = realNow; }
  });
});
