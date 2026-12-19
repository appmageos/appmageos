// Plays the harness film (serve.mjs) once from a cold browser profile, edits it mid-play, jumps ahead into a part
// that has not loaded, and reports one JSON line: time to first frame and to Play, stalls (and per 10 minutes),
// repeated frames (a video presenting an earlier frame again while playing, without a seek the viewer asked for),
// time waiting, bytes fetched again after the edit, and a warm reopen of the same profile.
// Usage: PLAYWRIGHT_CORE=<playwright-core/index.mjs> node run.mjs <old|new> <server url> [chromium|webkit]
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const pw = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const which = process.argv[2] ?? "new";
const base = (process.argv[3] ?? "http://127.0.0.1:47911").replace(/\/$/, "");
const browserName = process.argv[4] ?? "chromium";
const EDIT_AT = Number(process.env.EDIT_AT ?? 60), JUMP_AT = Number(process.env.JUMP_AT ?? 150), JUMP_TO = Number(process.env.JUMP_TO ?? 250);
const LIMIT_S = Number(process.env.LIMIT_S ?? 1e9); // stop playing at this film time (shorter runs)
const link = `${base}/${which}/`;
const profile = await mkdtemp(path.join(tmpdir(), `pl-${which}-`));

// in every page: when a layer first shows, and every frame each <video> presents (repeats: an earlier frame again)
const INSTRUMENT = () => {
  const m = window.__pl = { firstFrameAt: null, repeats: 0, replayedS: 0, frames: 0, userSeekAt: -1e9, worst: [] };
  const watch = v => {
    if (v.__pl) return; v.__pl = { last: null, src: "" };
    const cb = (now, meta) => {
      const e = window.studioPreview;
      const st = v.__pl;
      const src = v.currentSrc;
      if (src !== st.src) { st.src = src; st.last = null; }
      const visible = v.closest(".studio-preview-layer")?.style.visibility === "visible";
      if (visible && e?.clock?.playing && st.last !== null && meta.mediaTime < st.last - 0.02 && performance.now() - m.userSeekAt > 1500) {
        m.repeats++; m.replayedS += st.last - meta.mediaTime;
        if (m.worst.length < 10) m.worst.push({ t: e.clock.time(), from: st.last, to: meta.mediaTime });
      }
      if (visible) m.frames++;
      st.last = meta.mediaTime;
      if (v.isConnected) v.requestVideoFrameCallback(cb);
    };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(cb);
  };
  new MutationObserver(() => { for (const v of document.querySelectorAll("video")) watch(v); }).observe(document, { subtree: true, childList: true });
  const look = () => {
    if (m.firstFrameAt === null && [...document.querySelectorAll(".studio-preview-layer")].some(b => b.style.visibility === "visible")) m.firstFrameAt = performance.now();
    if (m.firstFrameAt === null) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};

async function open() {
  const type = pw[browserName];
  const ctx = await type.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 720 },
    ...(browserName === "chromium" ? { executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--autoplay-policy=no-user-gesture-required"] } : {}) });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  const errs = [];
  page.on("pageerror", e => errs.push(String(e)));
  await page.addInitScript(INSTRUMENT);
  const t0 = Date.now();
  await page.goto(link);
  await page.waitForFunction(() => window.__pl?.firstFrameAt !== null && window.studioPreview?.plan, null, { timeout: Number(process.env.OPEN_LIMIT_MS ?? 120000) });
  const firstFrameMs = Math.round(await page.evaluate(() => window.__pl.firstFrameAt));
  await page.waitForFunction(() => window.studioPreview.preloadState?.()?.ready, null, { timeout: Number(process.env.OPEN_LIMIT_MS ?? 120000) });
  const playReadyMs = Date.now() - t0;
  return { ctx, page, errs, firstFrameMs, playReadyMs };
}

await fetch(`${base}/${which}/__reset`);
let cold;
try { cold = await open(); } catch (err) {
  // never showed a frame (or never offered Play) within the limit: that is the result
  console.log(JSON.stringify({ engine: which, browser: browserName, firstFrameMs: null, playReadyMs: null, error: String(err.message).split("\n")[0] }));
  process.exit(1);
}
const { page } = cold;
if (process.env.DIAG) await page.evaluate(() => {
  // every backward move of the clock, and of a video, with where it came from
  const e = window.studioPreview; window.__back = [];
  const set = e.clock.set.bind(e.clock);
  e.clock.set = x => { const was = e.clock.time(); if (x < was - 0.3) window.__back.push({ kind: "clock", was: +was.toFixed(3), to: +x.toFixed(3), stack: new Error().stack.split("\n").slice(2, 7).join(" | ") }); return set(x); };
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", { configurable: true, get() { return desc.get.call(this); },
    set(x) { const was = desc.get.call(this); if (this.tagName === "VIDEO" && x < was - 0.3 && x > 0.05) window.__back.push({ kind: "video", was: +was.toFixed(3), to: +x.toFixed(3), clock: +e.clock.time().toFixed(3), stack: new Error().stack.split("\n").slice(2, 7).join(" | ") }); desc.set.call(this, x); } });
});
const playStart = Date.now();
await page.evaluate(() => window.studioPreview.play());
let edited = false, jumped = false, editMs = null, appliedMs = null;
const diag = [];
const duration = await page.evaluate(() => window.studioPreview.plan.duration);
for (;;) {
  const s = await page.evaluate(() => ({ t: window.studioPreview.clock.time(), playing: window.studioPreview.clock.playing, rev: window.studioPreview.manifest.revision, stalled: window.studioPreview.stalled, repeats: window.__pl.repeats }));
  if (!edited && s.t >= EDIT_AT) { edited = true; editMs = Date.now(); await fetch(`${base}/${which}/__edit`); }
  if (edited && appliedMs === null && s.rev === "r2") appliedMs = Date.now() - editMs;
  if (!jumped && s.t >= JUMP_AT && JUMP_TO > JUMP_AT) {
    jumped = true;
    await page.evaluate(to => { window.__pl.userSeekAt = performance.now(); window.__pl.jumpFrom = performance.now(); window.studioPreview.seek(to, { settle: false }); }, JUMP_TO);
  }
  if (process.env.DIAG && (s.stalled || s.repeats)) diag.push(await page.evaluate(() => {
    const e = window.studioPreview;
    return { t: +e.clock.time().toFixed(3), stalled: e.stalled, blocked: e.blocked?.list ?? null, files: e.loader?.state(),
      videos: [...e.clips.values()].filter(r => r.kind === "media").map(r => { const v = e.videoOf(r); return v && { clip: r.layer.clipId, rs: v.readyState, ns: v.networkState, src: (v.currentSrc || v.src || "").slice(0, 8), ct: +v.currentTime.toFixed(3), paused: v.paused, vis: r.box.style.visibility, seeking: v.seeking || r.seeking, err: v.error?.code ?? null }; }) };
  }));
  if ((!s.playing && Date.now() - playStart > 5000) || s.t >= Math.min(duration, LIMIT_S) - 0.2) break;
  if (Date.now() - playStart > (duration + 240) * 1000) break;
  await new Promise(r => setTimeout(r, 250));
}
const playWallS = (Date.now() - playStart) / 1000;
if (process.env.DIAG) await (await import("node:fs/promises")).writeFile(process.env.DIAG, JSON.stringify({ back: await page.evaluate(() => window.__back), diag }, null, 1));
// the browser's memory while playing (every process of this profile): stored files play from disk-backed blob: URLs
async function profileRssMB() {
  const procs = new Map(); // pid -> {ppid, kb, cmd}
  for (const pid of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const st = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
    const cmd = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    procs.set(Number(pid), { ppid: Number(/PPid:\s+(\d+)/.exec(st)?.[1] ?? 0), kb: Number(/VmRSS:\s+(\d+)/.exec(st)?.[1] ?? 0), cmd });
  }
  const roots = [...procs].filter(([, p]) => p.cmd.includes(profile)).map(([pid]) => pid);
  const seen = new Set(roots);
  for (let grew = true; grew;) { grew = false; for (const [pid, p] of procs) if (!seen.has(pid) && seen.has(p.ppid)) { seen.add(pid); grew = true; } }
  let kb = 0;
  for (const pid of seen) kb += procs.get(pid).kb;
  return Math.round(kb / 1024);
}
const rssMB = await profileRssMB();
const end = await page.evaluate(() => ({ s: window.studioPreview.state(), pl: window.__pl, stats: window.studioPreview.stats }));
const stats = await (await fetch(`${base}/${which}/__stats`)).json();
await cold.ctx.close();

// bytes after the edit: for files the first revision already had (fetched again), and for the new ones
// (a file counts as had once a transfer of it completed before the edit; a cut-off transfer is "aborted" waste)
const before = new Set(stats.log.filter(e => stats.editAt && e.at < stats.editAt && (e.complete || e.status === 304 || !String(e.u).match(/^(proxies|audio|media)\//))).map(e => e.u));
const abortedMB = +(stats.log.filter(e => e.complete === false).reduce((n, e) => n + e.bytes, 0) / 1e6).toFixed(2);
const after = stats.log.filter(e => stats.editAt && e.at >= stats.editAt);
const reBytes = after.filter(e => before.has(e.u)).reduce((n, e) => n + e.bytes, 0);
const reByUrl = {};
for (const e of after.filter(e => before.has(e.u) && e.bytes)) reByUrl[e.u] = (reByUrl[e.u] ?? 0) + e.bytes;
const reTop = Object.entries(reByUrl).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([u, b]) => `${u}:${Math.round(b / 1e3)}kB`);
const newBytes = after.filter(e => !before.has(e.u) && /edit\d/.test(e.u)).reduce((n, e) => n + e.bytes, 0);
const total = stats.log.reduce((n, e) => n + e.bytes, 0);
const requests = stats.log.length;

// warm: the same profile opened again (the second visit)
const warm = await open();
const warmStats = await (await fetch(`${base}/${which}/__stats`)).json();
const warmBytes = warmStats.log.slice(stats.log.length).reduce((n, e) => n + e.bytes, 0);
await warm.ctx.close();
await rm(profile, { recursive: true, force: true });

const played = Math.min(end.s.t, duration);
console.log(JSON.stringify({
  engine: which, browser: browserName, firstFrameMs: cold.firstFrameMs, playReadyMs: cold.playReadyMs, playWallS: Math.round(playWallS), filmS: duration, playedS: Math.round(played),
  stalls: end.s.stalls, stallsPer10Min: Math.round((end.s.stalls / Math.max(1, played)) * 600 * 10) / 10, waitMs: end.s.waitMs, stallLog: end.s.stallLog.slice(0, 8),
  repeats: end.pl.repeats, replayedS: Math.round(end.pl.replayedS * 10) / 10, worstRepeats: end.pl.worst.slice(0, 5), framesShown: end.pl.frames,
  edit: { appliedMs, reDownloadedMB: +(reBytes / 1e6).toFixed(2), reTop, newMB: +(newBytes / 1e6).toFixed(2) },
  totalMB: +(total / 1e6).toFixed(1), abortedMB, requests, rssMB, warm: { firstFrameMs: warm.firstFrameMs, playReadyMs: warm.playReadyMs, bytesMB: +(warmBytes / 1e6).toFixed(2) },
  blankLayers: end.s.blankLayers, quality: end.s.quality, qualityNote: end.s.qualityNote, errs: [...cold.errs, ...warm.errs].slice(0, 5),
}));
