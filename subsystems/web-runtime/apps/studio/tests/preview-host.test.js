// One wiring for both preview hosts ("I hope these are also part of the Studio app and not just the
// preview page, since they share common code"): PreviewHost follows the document, shows the toast and the error dot,
// pauses while hidden and remembers the viewer's choices, for the link page and Studio's preview pane alike.
import { test, expect, describe } from "bun:test";
import { readFile } from "node:fs/promises";
import { PreviewHost, planErrorText } from "../src/client/preview/PreviewHost.js";
import { TAB_PAUSE_KEY } from "../src/client/preview/TabPause.js";

const manifest = (revision, { format = "wide", scenes, error = null } = {}) => ({
  planKey: `k-${revision}`, revision, tier: "final", range: { from: 0, to: 60 }, error, qualities: { "1080p": {} },
  plan: { fps: 30, duration: 60, format: { id: format }, scenes: scenes ?? [{ id: "s01", start: 0 }, { id: "s02", start: 30 }], layers: [], audio: [] },
  media: {}, overlays: {}, audio: { sources: {} },
});

const memory = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };
const fakeDoc = () => { const d = { visibilityState: "visible", l: null, addEventListener: (_, f) => { d.l = f; }, removeEventListener: () => { d.l = null; } };
  d.hide = () => { d.visibilityState = "hidden"; d.l?.(); }; d.show = () => { d.visibilityState = "visible"; d.l?.(); }; return d; };

function fakeEngine(m, { playing = true, t = 12.5, swapFails = false } = {}) {
  const e = { manifest: m, range: m.range, clock: { playing, time: () => t }, calls: [], exactAvailable: false };
  e.play = () => { e.calls.push("play"); e.clock.playing = true; };
  e.pause = () => { e.calls.push("pause"); e.clock.playing = false; };
  e.swapPlan = async next => {
    if (swapFails) throw new Error("decoder gone");
    e.calls.push(`swap:${next.revision}`); e.manifest = next; e.range = next.range; return { kept: 1, dropped: 0, t };
  };
  e.state = () => ({ t, playing: e.clock.playing, revision: e.manifest.revision });
  return e;
}

function fakeChrome() {
  const c = { status: {}, toasts: [], calls: [], range: null };
  c.setStatus = patch => { Object.assign(c.status, patch); };
  c.renderScenes = () => c.calls.push("renderScenes");
  c.update = s => c.calls.push(`update:${s.revision}`);
  c.toast = text => c.toasts.push(text);
  return c;
}

/** A host with timers run by hand and plan.json answered from `answers` (the last one repeats); no event stream. */
function harness({ m = manifest("r1"), answers = [m], engine = fakeEngine(m), storage = memory(), doc = fakeDoc() } = {}) {
  const timers = new Map(); let next = 1;
  const t = { setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id) };
  const tick = async () => { for (const [id, x] of [...timers]) { timers.delete(id); await x.fn(); } };
  const queue = [...answers], fetched = [];
  const fetch = async url => { fetched.push(url); const a = queue.length > 1 ? queue.shift() : queue[0]; return { json: async () => a }; };
  const chrome = fakeChrome(), reloads = [], applied = [], errors = [];
  const host = new PreviewHost({ engine, chrome, base: "http://studio.test/preview/abc/", prefsKey: "studio:demo", reload: at => reloads.push(at),
    onApplied: (r, before) => applied.push([before.revision, engine.manifest.revision, r.kept]), onError: (text, error) => errors.push([text, error]),
    doc, storage, fetch, EventSource: null, timers: t });
  return { host, engine, chrome, reloads, applied, errors, fetched, tick, doc, storage, timers };
}

describe("PreviewHost: a newer revision is applied by itself", () => {
  test("while playing: swapped in place, playhead and play state kept, the chrome follows, a toast names the scenes", async () => {
    const r2 = manifest("r2", { scenes: [{ id: "s01", start: 0 }, { id: "s02", start: 30 }] });
    r2.plan.layers = [{ clipId: "c", type: "media", media: "m.mp4", at: 31, duration: 4 }];
    const h = harness({ answers: [r2] });
    await h.host.start({ quality: async () => {}, audio: async () => {}, rate: async () => {} });
    await h.tick();
    expect(h.fetched[0]).toBe("http://studio.test/preview/abc/plan.json");
    expect(h.engine.calls).toEqual(["swap:r2"]);              // no pause, no reload, no click
    expect(h.engine.clock.playing).toBe(true);
    expect(h.chrome.range).toEqual(r2.range);
    expect(h.chrome.calls).toEqual(["renderScenes", "update:r2"]);
    expect(h.applied).toEqual([["r1", "r2", 1]]);            // the host's own follow-up (Studio: timeline, QA, state)
    expect(h.chrome.toasts).toEqual(["Updated · s02"]);
    expect(h.host.state()).toMatchObject({ applied: 1, waiting: false, pauseWhenHidden: true });
  });

  test("another format reloads at the same time instead of swapping; a failed swap reloads too", async () => {
    const h = harness({ answers: [manifest("r2", { format: "square" })] });
    await h.host.start({});
    await h.tick();
    await Promise.resolve(); await Promise.resolve();
    expect(h.engine.calls).toEqual([]);
    expect(h.reloads).toEqual([12.5]);
    const m = manifest("r1");
    const g = harness({ m, answers: [manifest("r2")], engine: fakeEngine(m, { swapFails: true, t: 3 }) });
    await g.host.start({});
    await g.tick();
    await Promise.resolve(); await Promise.resolve();
    expect(g.reloads).toEqual([3]);
    expect(g.chrome.toasts).toEqual([]);
  });

  test("a newer edit that failed: the corner dot with the reason, the last good revision kept; cleared once one compiles", async () => {
    const error = { revision: "r2", stage: "compile", problems: ["clip c: unknown param tone", "clip d: no take"] };
    const h = harness({ answers: [{ ...manifest("r1"), error }, manifest("r3")] });
    await h.host.start({});
    await h.tick();
    expect(h.engine.calls).toEqual([]);                      // r1 still plays
    expect(h.chrome.status.error).toBe(planErrorText(error, "r1"));
    expect(h.chrome.status.error).toContain("clip c: unknown param tone");
    expect(h.chrome.status.error).toContain("\nclip d: no take");
    expect(h.errors.at(-1)[0]).toBe(h.chrome.status.error);  // Studio keeps it as studio.preview.state planError
    await h.tick();
    expect(h.engine.calls).toEqual(["swap:r3"]);
    expect(h.chrome.status.error).toBe(null);
    expect(h.errors.at(-1)).toEqual([null, null]);
  });
});

describe("PreviewHost: pause while hidden, and the viewer's choices", () => {
  test("a hidden window pauses a playing preview and resumes it on return; the menu item follows the option", async () => {
    const h = harness();
    expect(h.chrome.status.tabPause).toBe(true);             // the menu item shows, checked
    h.doc.hide(); expect(h.engine.calls).toEqual(["pause"]);
    h.doc.show(); expect(h.engine.calls).toEqual(["pause", "play"]);
    expect(h.host.setTabPause(false)).toBe(false);
    expect(h.chrome.status.tabPause).toBe(false);
    expect(h.storage.getItem(TAB_PAUSE_KEY)).toBe("off");
    h.doc.hide(); expect(h.engine.calls).toEqual(["pause", "play"]);
    h.host.stop();
    expect(h.doc.l).toBe(null);                              // no listener left behind when the preview closes
  });

  test("quality, sound and speed are remembered per key and put back through the host's actions", async () => {
    const storage = memory();
    harness({ storage }).host.remember({ quality: "1080p", rate: 1.5 });
    const calls = [];
    const actions = { quality: async x => calls.push(["quality", x.quality]), audio: async x => calls.push(["audio", x.mode]), rate: async x => calls.push(["rate", x.rate]) };
    expect(await harness({ storage }).host.start(actions)).toEqual(["quality", "rate"]);
    expect(calls).toEqual([["quality", "1080p"], ["rate", 1.5]]);
    expect([...storage.m.keys()]).toContain("studio-preview-prefs:studio:demo");
  });
});

describe("one wiring for the page and Studio's pane", () => {
  const read = rel => readFile(new URL(`../src/client/${rel}`, import.meta.url), "utf8");

  test("both hosts build PreviewHost; neither keeps its own follower, polling, tab pause or prefs", async () => {
    const page = await read("preview/PreviewPage.js"), studio = await read("components/OsStudioApp.js") + await read("tabs/ProjectTab.js");
    for (const text of [page, studio]) {
      expect(text).toMatch(/new PreviewHost\(\{/);
      expect(text).not.toMatch(/new PlanFollower|new TabPause|new PreviewPrefs|updatePending/);
    }
    expect(studio).not.toMatch(/watchPreviewPlan|previewPending|plan\.json/); // no second revision source
  });

  test("Studio: every new control runs an app command; choices are remembered by the commands themselves", async () => {
    const studio = await read("components/OsStudioApp.js") + await read("tabs/ProjectTab.js");
    expect(studio).toMatch(/tabPause: \(\{ on \}\) => run\(app\.autopausePreview, \{ on \}\)/);
    expect(studio).toMatch(/id: "studio\.preview\.autopause"/);
    expect(studio).toMatch(/\["preview-update", \{ key: "r" \}[^\n]*run\(this\.applyPreview\(\)\)/);
    expect(studio).toMatch(/setQuality\(quality\); s\.previewHost\?\.remember\(\{ quality \}\)/);
    expect(studio).toMatch(/setAudioMode\(mode\); s\.previewHost\?\.remember\(\{ audio: mode \}\)/);
    expect(studio).toMatch(/setRate\(rate\); s\.previewHost\?\.remember\(\{ rate \}\)/);
    expect(studio).toMatch(/prefsKey: `studio:\$\{this\.project\}`/);
    expect(studio).toMatch(/closePreviewEngine\(\{ keepPoster = false \} = \{\}\) \{\n\s*this\.previewHost\?\.stop\(\);/);
    // the chrome has no Apply button any more: nothing holds an update back
    const chrome = await read("preview/PreviewChrome.js");
    expect(chrome).not.toMatch(/data-pc="apply"/);
  });
});
