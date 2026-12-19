import { describe, expect, test } from "bun:test";
import { TabPause, TAB_PAUSE_KEY } from "../src/client/preview/TabPause.js";
import { PreviewPrefs } from "../src/client/preview/PreviewPrefs.js";

const memory = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };
const fakeDoc = () => { const d = { visibilityState: "visible", l: null, addEventListener: (_, f) => { d.l = f; }, removeEventListener: () => {} };
  d.hide = () => { d.visibilityState = "hidden"; d.l(); }; d.show = () => { d.visibilityState = "visible"; d.l(); }; return d; };
const fakeEngine = playing => { const e = { clock: { playing }, calls: [] }; e.play = () => { e.calls.push("play"); e.clock.playing = true; }; e.pause = () => { e.calls.push("pause"); e.clock.playing = false; }; return e; };

describe("TabPause", () => {
  test("on by default: hiding a playing tab pauses, coming back resumes", () => {
    const doc = fakeDoc(), engine = fakeEngine(true), tp = new TabPause({ engine, doc, storage: memory() });
    expect(tp.enabled).toBe(true);
    doc.hide(); expect(engine.calls).toEqual(["pause"]);
    doc.show(); expect(engine.calls).toEqual(["pause", "play"]);
  });
  test("a paused tab stays paused when it comes back", () => {
    const doc = fakeDoc(), engine = fakeEngine(false); new TabPause({ engine, doc, storage: memory() });
    doc.hide(); doc.show(); expect(engine.calls).toEqual([]);
  });
  test("turned off: nothing happens, and the choice is remembered", () => {
    const storage = memory(), doc = fakeDoc(), engine = fakeEngine(true), tp = new TabPause({ engine, doc, storage });
    tp.set(false); expect(storage.getItem(TAB_PAUSE_KEY)).toBe("off");
    doc.hide(); doc.show(); expect(engine.calls).toEqual([]);
    expect(new TabPause({ engine, doc: fakeDoc(), storage }).enabled).toBe(false);
  });
  test("played again by hand meanwhile: no second play", () => {
    const doc = fakeDoc(), engine = fakeEngine(true); new TabPause({ engine, doc, storage: memory() });
    doc.hide(); engine.play(); doc.show(); expect(engine.calls).toEqual(["pause", "play"]);
  });
});

describe("PreviewPrefs", () => {
  const recorder = () => { const calls = []; return { calls, actions: { quality: async x => calls.push(["quality", x.quality]), audio: async x => calls.push(["audio", x.mode]), rate: async x => calls.push(["rate", x.rate]) } }; };
  test("1080p chosen survives a refresh", async () => {
    const storage = memory();
    new PreviewPrefs({ key: "/p/x/", storage }).save({ quality: "1080p", rate: 1.5 });
    const { calls, actions } = recorder();
    const done = await new PreviewPrefs({ key: "/p/x/", storage }).restore(actions, { qualities: ["540p", "1080p"] });
    expect(done).toEqual(["quality", "rate"]);
    expect(calls).toEqual([["quality", "1080p"], ["rate", 1.5]]);
  });
  test("a choice the plan cannot honour is skipped; links are kept apart", async () => {
    const storage = memory();
    new PreviewPrefs({ key: "/p/a/", storage }).save({ quality: "1080p", audio: "exact" });
    const { calls, actions } = recorder();
    expect(await new PreviewPrefs({ key: "/p/a/", storage }).restore(actions, { qualities: ["540p"], exactAvailable: false })).toEqual([]);
    expect(await new PreviewPrefs({ key: "/p/b/", storage }).restore(actions, { qualities: ["540p", "1080p"] })).toEqual([]);
    expect(calls).toEqual([]);
  });
});
