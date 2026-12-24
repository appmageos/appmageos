import { test, expect } from "bun:test";
import { mkdtemp, writeFile, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PreviewLive, parsePreviewPath, contentType, documentStamp } from "../src/server/services/PreviewLive.js";
import { SessionServer } from "../../user-session-server/src/session/SessionServer.js";
import { pageStorage } from "../src/client/preview/PageStorage.js";
import { registerPreviewRoute, issueLiveLink, issueGrant, PREVIEW_ROUTE } from "../src/server/services/StudioPreview.js";

// The session server matches a handler's whole path (SessionServer.js matchPattern): ":name(*)" is the only wildcard.
function sessionMatch(pattern, pathname) {
  const re = new RegExp(`^${pattern.replace(/:([a-zA-Z0-9_]+)(\(\*\))?/g, (_, k, w) => (w ? "(.+)" : "([^/]+)"))}$`);
  return re.test(pathname);
}

test("the preview route is reachable on the session server (a bare prefix never matched: the in-app 404)", () => {
  const routes = [];
  registerPreviewRoute({ appServer: { getFileServer: () => ({ registerHandler: (p, h) => routes.push(p) }) } }, null);
  for (const file of ["plan.json", "proxies/a.mp4", "index.html", "player/PreviewPage.js"])
    expect(routes.some(route => sessionMatch(route, `${PREVIEW_ROUTE}/AAAAAAAAAAAAAAAAAAAAAAAA/${file}`))).toBe(true);
});

test("the player is Studio's own page; every project page runs in an origin of its own", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bundle-"));
  await writeFile(path.join(dir, "index.html"), "<p>from the project</p>");
  const session = new SessionServer({ authenticate: async () => ({ userId: "1000", appId: "org.appmage.Studio" }) });
  const service = { appServer: session.appServer };
  registerPreviewRoute(service, { resolve: async (_spec, relative) => (/^(index\.html|player\/x\.html)$/.test(relative)
    ? { text: "<p>player</p>", type: "text/html; charset=utf-8" } : { text: "<p>overlay</p>", type: "text/html; charset=utf-8" }) });
  const live = issueLiveLink(service, { project: "p" });
  const policy = async (link, file) => {
    const r = await session.fetch(new Request(`http://localhost${PREVIEW_ROUTE}/${link}/${file}`));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    return { text: await r.text(), csp: r.headers.get("content-security-policy") };
  };
  const player = await policy(live, "index.html");
  expect(player.text).toContain("player");
  expect(player.csp).not.toContain("sandbox"); // its remembered choices and media store need its own origin
  const projectPages = [await policy(live, "compositions/ov-1.html"), await policy(live, "compositions%2Fsub/index.html")];
  const bundle = issueGrant(service, dir);
  projectPages.push(await policy(typeof bundle === "string" ? bundle : bundle.grant, "index.html"));
  for (const page of projectPages) {
    expect(page.csp).toStartWith("sandbox allow-scripts;");
    expect(page.csp).not.toContain("allow-same-origin");
  }
});

test("a page without site memory keeps its choices for the visit only", () => {
  expect(pageStorage({ get localStorage() { throw new Error("SecurityError"); } })).toBe(null);
  expect(pageStorage({ localStorage: "x" })).toBe("x");
});

test("preview paths: a link and a relative path, nothing else", () => {
  const r = "/api/studio/preview";
  expect(parsePreviewPath(`${r}/AAAAAAAAAAAAAAAAAAAAAAAA/player/PreviewEngine.js`, r)).toEqual({ link: "AAAAAAAAAAAAAAAAAAAAAAAA", relative: "player/PreviewEngine.js" });
  for (const bad of [`${r}/short/plan.json`, `${r}/AAAAAAAAAAAAAAAAAAAAAAAA/../x`, `${r}/AAAAAAAAAAAAAAAAAAAAAAAA/a//b`, `${r}/AAAAAAAAAAAAAAAAAAAAAAAA/`, `/api/other/AAAAAAAAAAAAAAAAAAAAAAAA/x`, `${r}/AAAAAAAAAAAAAAAAAAAAAAAA/./x`])
    expect(parsePreviewPath(bad, r)).toBe(null);
  expect(contentType("a/b.js")).toMatch(/javascript/); // module scripts need a JS type
  expect(contentType("x.mp4")).toBe("video/mp4");
});

test("a live link is reused per document and format", () => {
  const svc = {};
  const a = issueLiveLink(svc, { project: "p" }), b = issueLiveLink(svc, { project: "p" }), c = issueLiveLink(svc, { project: "q" });
  expect(a).toBe(b);
  expect(a).not.toBe(c);
  expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
});

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "live-"));
  for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) await writeFile(path.join(dir, f), "{}");
  await mkdir(path.join(dir, "compositions"));
  return dir;
}

test("the plan is compiled again only when the document changed, and a failed compile keeps the last good plan", async () => {
  const dir = await fixture();
  let n = 0, fail = false;
  const live = new PreviewLive({ open: async () => ({ dir }) }, Error, {
    compile: async () => { n++; return fail ? { problems: ["clip x: no such asset"], state: { revision: "r2" } } : { rev: `r${n}` }; },
  });
  live.manifest = async (_spec, c) => ({ manifest: { revision: c.rev, pending: [] }, serve: new Map() });
  const spec = { project: "p" };
  expect((await live.planJson(spec)).body.revision).toBe("r1");
  expect((await live.planJson(spec)).body.revision).toBe("r1");
  expect(n).toBe(1); // unchanged: no compile
  fail = true;
  await writeFile(path.join(dir, "timeline.json"), "{ }");
  const later = new Date(Date.now() + 5000);
  await utimes(path.join(dir, "timeline.json"), later, later);
  const r = await live.planJson(spec);
  expect(n).toBe(2);
  expect(r.status).toBe(200);
  expect(r.body.revision).toBe("r1");                      // still the last good plan
  expect(r.body.error.problems[0]).toMatch(/no such asset/); // and what failed
  fail = false;
  await writeFile(path.join(dir, "compositions", "c.html"), "<div>");
  const fixed = await live.planJson(spec);
  expect(fixed.body.revision).toBe("r3");
  expect(fixed.body.error).toBe(null);
});

test("a document's stamp follows its state files and compositions", async () => {
  const dir = await fixture();
  const a = await documentStamp(dir);
  expect(await documentStamp(dir)).toBe(a);
  await writeFile(path.join(dir, "compositions", "x.html"), "x");
  expect(await documentStamp(dir)).not.toBe(a);
});

test("only files the plan names are served; a missing proxy answers 'being made' and starts it", async () => {
  const dir = await fixture();
  const proxy = path.join(dir, "p.mp4");
  let made = 0;
  const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({}) });
  live.manifest = async () => ({ manifest: { pending: [] }, serve: new Map([["proxies/p.mp4", { file: proxy, make: async () => { made++; await writeFile(proxy, "v"); } }], ["compositions/ov-k.html", { html: "<p>x</p>" }]]) });
  const spec = { project: "p" };
  expect(await live.resolve(spec, "takes/raw.mp4")).toBe(null);
  expect(await live.resolve(spec, "files/home/someone/secret.txt")).toBe(null);
  const first = await live.resolve(spec, "proxies/p.mp4");
  expect(first.status).toBe(503);
  await live.work.get(proxy);
  expect(made).toBe(1);
  expect((await live.resolve(spec, "proxies/p.mp4")).file).toBe(proxy);
  const page = await live.resolve(spec, "compositions/ov-k.html");
  expect(page.text).toContain("__seek"); // the relay is added
  expect((await live.resolve(spec, "index.html")).text).toContain('src="./player/');
});

test("an MP4 with its index after the media is detected (live proxies are moved index-first for WebKit)", async () => {
  const { moovAfterData } = await import("../src/server/services/PreviewLive.js");
  const dir = await mkdtemp(path.join(tmpdir(), "mp4-"));
  const box = (type, n) => { const b = Buffer.alloc(8 + n); b.writeUInt32BE(8 + n, 0); b.write(type, 4, "latin1"); return b; };
  await writeFile(path.join(dir, "end.mp4"), Buffer.concat([box("ftyp", 24), box("free", 0), box("mdat", 100), box("moov", 20)]));
  await writeFile(path.join(dir, "first.mp4"), Buffer.concat([box("ftyp", 24), box("moov", 20), box("mdat", 100)]));
  expect(await moovAfterData(path.join(dir, "end.mp4"))).toBe(true);
  expect(await moovAfterData(path.join(dir, "first.mp4"))).toBe(false);
});

test("draft proxies are written index-first", async () => {
  const src = await Bun.file(new URL("../src/server/render/OfflineRenderer.js", import.meta.url)).text();
  const make = src.slice(src.indexOf("async makeProxy("), src.indexOf("async makeProxy(") + 1500);
  expect(make).toContain('"-movflags", "+faststart"');
});

test("the Loading… badge appears while frames keep asking (it was postponed forever by per-frame calls)", async () => {
  const { PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
  const textEl = { textContent: "" };
  const fake = {
    plan: { layers: [] }, t: 1, clock: { playing: true, time: () => 1 }, decoders: new Map(), loadingTimer: 0, loading: [],
    loadingEl: { hidden: true, querySelector: () => textEl },
    clips: new Map([["take", { kind: "media", layer: { at: 0, duration: 5 }, el: { tagName: "VIDEO", readyState: 0 }, seeking: false }]]),
  };
  const update = PreviewEngine.prototype.updateLoading.bind(fake);
  fake.updateLoading = update;
  const started = Date.now();
  while (Date.now() - started < 700) { update(); await new Promise(r => setTimeout(r, 16)); } // a playing page: every frame
  expect(fake.loadingEl.hidden).toBe(false);
  expect(textEl.textContent).toBe("Loading…");
  fake.clips.get("take").el.readyState = 4;
  update();
  expect(fake.loadingEl.hidden).toBe(true);
});

test("the live mix is the default sound; exact is offered only when this plan's master mix exists", async () => {
  const { PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
  globalThis.Audio ??= class { constructor(src) { this.src = src; } pause() {} load() {} removeAttribute() {} };
  const make = audio => Object.assign(Object.create(PreviewEngine.prototype), { manifest: { audio }, baseUrl: "/x/", url: u => `/x/${u}`, clock: { playing: false, time: () => 0 }, listeners: new Set(), sounds: new Map() });
  const both = make({ mix: "audio/mix-k.m4a", sources: { "takes/a.mp4": "audio/a.m4a" } });
  both.buildAudio();
  expect(both.audioMode).toBe("live");
  expect(both.exactAvailable).toBe(true);
  expect(both.mix ?? null).toBe(null); // nothing fetched for a mix nobody chose
  await both.setAudioMode("exact");
  expect(both.audioMode).toBe("exact");
  await both.setAudioMode("live");
  expect(both.audioMode).toBe("live");
  const liveOnly = make({ mix: null, sources: { "takes/a.mp4": "audio/a.m4a" } });
  liveOnly.buildAudio();
  expect(liveOnly.exactAvailable).toBe(false);
  await expect(liveOnly.setAudioMode("exact")).rejects.toThrow(/no cached master mix/);
  const { liveGainDb } = await import("../src/server/services/PreviewLive.js");
  expect(liveGainDb({})).toBe(4);              // -14 LUFS target, narration near -18
  expect(liveGainDb({ loudnessLufs: -16 })).toBe(2);
});

test("the link still serves sw.js at its root, as a worker that removes itself and its cache (files live in the page's store)", async () => {
  const dir = await fixture();
  const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({}) });
  live.manifest = async () => ({ manifest: { pending: [] }, serve: new Map() });
  const sw = await live.resolve({ project: "p" }, "sw.js");
  expect(sw.file).toMatch(/client\/preview\/sw\.js$/);
  const src = await Bun.file(sw.file).text();
  expect(src).toMatch(/registration\.unregister\(\)/);
  expect(src).toMatch(/caches\.delete/);
  expect(src).not.toMatch(/addEventListener\("fetch"/); // it never answers a request any more
  const page = await Bun.file(new URL("../src/client/preview/PreviewPage.js", import.meta.url)).text();
  expect(page).not.toMatch(/serviceWorker\.register\(/);
});

test("a newer plan is applied in place: the playhead and unchanged clips' elements stay, changed clips are replaced", async () => {
  const { PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
  const layer = (clipId, extra) => ({ clipId, type: "media", mediaKind: "video", media: `t/${clipId}.mp4`, at: 0, duration: 10, in: 0, ...extra });
  const plan = layers => ({ fps: 30, duration: 60, format: { id: "wide" }, layers, audio: [] });
  const oldM = { planKey: "a", revision: "r1", plan: plan([layer("keep"), layer("moved"), layer("gone")]), media: { "t/keep.mp4": "proxies/k.mp4", "t/moved.mp4": "proxies/m1.mp4", "t/gone.mp4": "proxies/g.mp4" }, overlays: {}, audio: { sources: {} } };
  const newM = { planKey: "b", revision: "r2", plan: plan([layer("keep", { at: 1 }), layer("moved"), layer("new")]), media: { "t/keep.mp4": "proxies/k.mp4", "t/moved.mp4": "proxies/m2.mp4", "t/new.mp4": "proxies/n.mp4" }, overlays: {}, audio: { sources: {} } };
  const el = () => ({ style: {} });
  const unmounted = [];
  let now = 12.5;
  const e = Object.assign(Object.create(PreviewEngine.prototype), {
    manifest: oldM, plan: oldM.plan, sounds: new Map(), stats: {}, listeners: new Set(),
    clock: { playing: true, time: () => now, set: t => { now = t; } },
    clips: new Map(["keep", "moved", "gone"].map(id => [id, { kind: "media", layer: oldM.plan.layers.find(l => l.clipId === id), box: el(), el: el(), group: undefined }])),
    render() {}, emit() {}, settled: async () => true, buildAudio() {},
  });
  e.unmount = id => { unmounted.push(id); e.clips.delete(id); };
  const keepRec = e.clips.get("keep");
  const r = await e.swapPlan(newM);
  expect(r).toEqual({ kept: 1, dropped: 2, t: 12.5, soundsKept: 0 });
  expect(unmounted.sort()).toEqual(["gone", "moved"]);  // a changed file is a new element; a removed clip goes
  expect(e.clips.get("keep")).toBe(keepRec);             // the same element (decoder and buffer kept)
  expect(keepRec.layer.at).toBe(1);                      // with the new timing
  expect(PreviewEngine.planIdentity(e.manifest)).not.toBe(PreviewEngine.planIdentity(oldM));
});

test("a plan is checked before the preview switches: missing media, a scene with nothing to show, or a new caption failure keep the last good plan", async () => {
  const { validatePreview } = await import("../src/server/services/PreviewLive.js");
  const dir = await fixture();
  await writeFile(path.join(dir, "take.mp4"), "x");
  const doc = { dir, resolveMedia: rel => path.join(dir, rel) };
  const layer = (clipId, media, at) => ({ clipId, type: "media", mediaKind: "video", media, at, duration: 5, in: 0 });
  const plan = (layers, captionAudit) => ({ fps: 30, duration: 10, format: { id: "wide", width: 1920, height: 1080 }, layers, audio: [], scenes: [{ id: "a", start: 0, end: 5 }, { id: "b", start: 5, end: 10 }], captionAudit });
  const built = (p, media) => ({ manifest: { plan: p, media, overlays: {}, audio: { sources: {} }, range: { from: 0, to: 10 } } });
  // good: both scenes have their file
  const ok = plan([layer("x", "take.mp4", 0), layer("y", "take.mp4", 5)]);
  const good = built(ok, { "take.mp4": "proxies/t.mp4" });
  const v = await validatePreview(good, { plan: ok, state: { revision: "r1" }, doc }, null);
  expect(v.problems).toEqual([]);
  expect(v.summary).toMatchObject({ passed: true, scenes: 2, media: 1 });
  // a missing file, and a scene whose clip has no file mapped
  const bad = plan([layer("x", "take.mp4", 0), layer("y", "gone.mp4", 5)]);
  const v2 = await validatePreview(built(bad, { "take.mp4": "proxies/t.mp4", "gone.mp4": "proxies/g.mp4" }), { plan: bad, state: { revision: "r2" }, doc }, good);
  expect(v2.error.stage).toBe("media");
  expect(v2.problems).toContain("media missing: gone.mp4");
  const v3 = await validatePreview(built(bad, { "take.mp4": "proxies/t.mp4" }), { plan: bad, state: { revision: "r2" }, doc }, good);
  expect(v3.error).toMatchObject({ stage: "scenes", revision: "r2" });
  expect(v3.problems[0]).toMatch(/scene b: y has nothing to show/);
});

test("the live preview keeps the last good plan when a newer one fails its checks, and says why", async () => {
  const dir = await fixture();
  await writeFile(path.join(dir, "take.mp4"), "x");
  let missing = false, n = 0;
  const live = new PreviewLive({ open: async () => ({ dir }) }, Error, { compile: async () => ({ rev: `r${++n}`, doc: { resolveMedia: rel => path.join(dir, rel) } }) });
  live.manifest = async (_spec, c) => ({ manifest: { revision: c.rev, pending: [], plan: { fps: 30, duration: 4, layers: [], audio: [] }, media: missing ? { "gone.mp4": "gone.mp4" } : {}, overlays: {}, audio: { sources: {} } }, serve: new Map() });
  const spec = { project: "p" };
  let bump = 0;
  const touch = async () => { const later = new Date(Date.now() + 5000 * ++bump); await utimes(path.join(dir, "timeline.json"), later, later); };
  expect((await live.planJson(spec)).body).toMatchObject({ revision: "r1", error: null, validation: { passed: true } });
  missing = true; await touch();
  const r = await live.planJson(spec);
  expect(r.body.revision).toBe("r1");                                  // not switched
  expect(r.body.error).toMatchObject({ stage: "media" });
  expect(r.body.error.problems[0]).toMatch(/media missing: gone\.mp4/);
  missing = false; await touch();
  expect((await live.planJson(spec)).body).toMatchObject({ revision: "r3", error: null });
});

test("a caption failure the shown plan already has does not freeze the preview; a new one does", async () => {
  const { validatePreview } = await import("../src/server/services/PreviewLive.js");
  const dir = await fixture();
  const doc = { dir, resolveMedia: rel => path.join(dir, rel) };
  const line = (clip, text, start) => ({ kind: "narration", clip, text, start, end: start + 1 });
  const plan = lines => ({ fps: 30, duration: 30, format: { id: "wide", width: 1920, height: 1080 }, layers: [], audio: [], scenes: [], captionAudit: { lines, playedTakes: [], oneLine: [] } });
  const built = p => ({ manifest: { plan: p, media: {}, overlays: {}, audio: { sources: {} }, range: { from: 0, to: 30 } } });
  const state = { revision: "r", assets: { assets: [] } };
  const dup = [line("n1", "Hello there", 1), line("n2", "Hello there", 3)]; // captioned twice: one failing line
  const shownPlan = built(plan(dup));
  const shown = await validatePreview(shownPlan, { plan: shownPlan.manifest.plan, state, doc }, null);
  expect(shown.summary.captions.failures).toBe(1);
  expect(shown.problems).toEqual([]);                       // with nothing shown yet, nothing to compare to
  shownPlan.validation = shown.summary;
  const same = built(plan([...dup, line("n3", "Something else", 9)]));
  expect((await validatePreview(same, { plan: same.manifest.plan, state, doc }, shownPlan)).problems).toEqual([]); // the known failure
  const worse = built(plan([...dup, line("n3", "Again", 9), line("n4", "Again", 10)]));
  const v = await validatePreview(worse, { plan: worse.manifest.plan, state, doc }, shownPlan);
  expect(v.error.stage).toBe("captions");
  expect(v.problems[0]).toMatch(/caption fails its audit: Again/);
});

test("live links work on the real StudioService (its previewLinks() method must not shadow the link map)", async () => {
  const { default: StudioService } = await import("../src/server/services/StudioService.js");
  const svc = Object.create(StudioService.prototype);
  const a = issueLiveLink(svc, { project: "p" });
  expect(issueLiveLink(svc, { project: "p" })).toBe(a);
  expect(issueLiveLink(svc, { project: "q" })).not.toBe(a);
});

test("picture quality: 540p is the media map, 1080p overlays its own proxies (never the raw take), switched in place", async () => {
  const { withQuality, PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
  const { proxyFileName, PROXY_QUALITIES } = await import("../src/server/render/OfflineRenderer.js");
  expect(proxyFileName("sha256-abc", { id: "a" })).toBe("sha256abc-p540q14.mp4");
  expect(proxyFileName("sha256-abc", { id: "a" }, PROXY_QUALITIES["1080p"])).toBe("sha256abc-p1080q18.mp4");
  const m = { media: { "t/a.mp4": "proxies/a-p540.mp4", "i/x.png": "i/x.png" }, qualities: { "1080p": { "t/a.mp4": "proxies/a-p1080.mp4" } } };
  const hd = withQuality(m, "1080p");
  expect(hd.media).toEqual({ "t/a.mp4": "proxies/a-p1080.mp4", "i/x.png": "i/x.png" });
  expect(withQuality(hd, "540p").media).toEqual(m.media);            // back to 540p from a 1080p manifest
  const e = Object.assign(Object.create(PreviewEngine.prototype), { quality: "540p", manifest: withQuality(m, "540p") });
  let swapped = null;
  e.swapPlan = async next => { swapped = withQuality(next, e.quality); return { dropped: 1 }; };
  expect(await e.setQuality("1080p")).toEqual({ quality: "1080p", changed: true, replaced: 1 });
  expect(swapped.media["t/a.mp4"]).toBe("proxies/a-p1080.mp4");
  expect(await e.setQuality("1080p")).toEqual({ quality: "1080p", changed: false });
  await expect(e.setQuality("4k")).rejects.toThrow(/unknown quality/);
});
