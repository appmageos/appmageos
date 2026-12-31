// The preview's calm chrome: no header, the video fills the page; one auto-hiding toolbar that
// shows on hover and pins on click; a scene strip from the grip; pins kept per link; the same in Studio and fullscreen.
import { test, expect, describe } from "bun:test";
import { readFile } from "node:fs/promises";
import { ChromeState } from "../src/client/preview/PreviewChrome.js";

const src = rel => readFile(new URL(`../src/client/preview/${rel}`, import.meta.url), "utf8");

function fakeTimers() {
  let now = 0, next = 1;
  const timers = new Map();
  return {
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: id => timers.delete(id),
    advance(ms) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } },
  };
}

function memoryStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m };
}

describe("ChromeState: what shows when", () => {
  test("idle: nothing shows; hovering the bottom of the video shows the toolbar, leaving hides it after a grace", () => {
    const clock = fakeTimers();
    const changes = [];
    const s = new ChromeState({ key: "l1", storage: memoryStorage(), graceMs: 1200, onChange: x => changes.push(x.toolbar.visible), ...clock });
    expect(s.snapshot()).toEqual({ toolbar: { pinned: false, visible: false }, scenes: { pinned: false, visible: false } });
    s.hold("toolbar", "zone");
    expect(s.visible("toolbar")).toBe(true);
    s.hold("toolbar", "bar");            // from the zone onto the toolbar
    s.release("toolbar", "zone");
    clock.advance(5000);
    expect(s.visible("toolbar")).toBe(true); // still over the toolbar
    s.release("toolbar", "bar");
    clock.advance(1199);
    expect(s.visible("toolbar")).toBe(true);
    clock.advance(1);
    expect(s.visible("toolbar")).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  test("a key reveals it for a moment; hide() closes it at once unless pinned", () => {
    const clock = fakeTimers();
    const s = new ChromeState({ key: "l2", storage: memoryStorage(), ...clock });
    s.reveal();
    expect(s.visible("toolbar")).toBe(true);
    s.hide();
    expect(s.visible("toolbar")).toBe(false);
    s.pin("toolbar", true);
    s.hide();
    expect(s.visible("toolbar")).toBe(true);
  });

  test("the scene strip: hovering the grip shows it (and keeps the toolbar up); clicking the grip pins it", () => {
    const clock = fakeTimers();
    const s = new ChromeState({ key: "l3", storage: memoryStorage(), graceMs: 500, ...clock });
    s.hold("scenes", "grip");
    expect(s.snapshot()).toEqual({ toolbar: { pinned: false, visible: true }, scenes: { pinned: false, visible: true } });
    s.release("scenes", "grip");
    clock.advance(500);
    expect(s.visible("scenes")).toBe(false);
    s.pin("scenes");                       // the grip's click toggles
    clock.advance(60_000);
    expect(s.snapshot()).toEqual({ toolbar: { pinned: false, visible: true }, scenes: { pinned: true, visible: true } });
    s.pin("scenes");                       // unpinned: a grace, then gone
    expect(s.visible("scenes")).toBe(true);
    clock.advance(500);
    expect(s.visible("scenes")).toBe(false);
    expect(s.visible("toolbar")).toBe(false);
  });

  test("pins are remembered per link, not across links", () => {
    const storage = memoryStorage();
    const a = new ChromeState({ key: "/p/tokA/", storage, ...fakeTimers() });
    a.pin("toolbar", true);
    a.pin("scenes", true);
    const again = new ChromeState({ key: "/p/tokA/", storage, ...fakeTimers() });
    expect(again.snapshot()).toEqual({ toolbar: { pinned: true, visible: true }, scenes: { pinned: true, visible: true } });
    const other = new ChromeState({ key: "/p/tokB/", storage, ...fakeTimers() });
    expect(other.snapshot().toolbar.pinned).toBe(false);
    expect(JSON.parse(storage.getItem("studio-preview-chrome:/p/tokA/"))).toEqual({ toolbar: true, scenes: true });
  });

  test("no storage (private mode) or a broken entry: unpinned, never an error", () => {
    const broken = { getItem: () => "{nope", setItem: () => { throw new Error("quota"); } };
    const s = new ChromeState({ key: "x", storage: broken, ...fakeTimers() });
    expect(s.snapshot().toolbar.pinned).toBe(false);
    expect(() => s.pin("toolbar", true)).not.toThrow();
    expect(new ChromeState({ key: "x", storage: null, ...fakeTimers() }).snapshot().toolbar.pinned).toBe(false);
  });
});

describe("the page and the shared chrome", () => {
  test("no header: the link page is only the stage (the chrome builds the rest) and a screen-reader note", async () => {
    const html = await src("player.html");
    expect(html).not.toMatch(/<header|sp-head|sp-title|sp-scenes|sp-transport/);
    expect(html).toMatch(/<main class="sp-app" id="sp-stage"[^>]*><\/main>/);
    const css = await src("preview-page.css");
    expect(css).toMatch(/\.sp-app\.pc-stage\s*\{\s*position:\s*fixed;\s*inset:\s*0;/); // the video fills the page
    expect(css).toMatch(/\.sp-note\s*\{[^}]*clip-path:\s*inset\(50%\)/);              // never over the video
  });

  test("hidden, nothing covers the video: toolbar and strip transparent and take no pointer; the cursor goes; controls are inert", async () => {
    const css = await src("preview-chrome.css");
    expect(css).toMatch(/\[data-toolbar="hidden"\] \.pc-bar\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none/);
    expect(css).toMatch(/\[data-scenes="hidden"\] \.pc-strip\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none/);
    expect(css).toMatch(/\[data-toolbar="hidden"\] \.pc-view\s*\{\s*cursor:\s*none/);
    expect(css).toMatch(/\.pc-zone\s*\{[^}]*\}/);
    expect(css).not.toMatch(/\.pc-zone\s*\{[^}]*background/); // the reveal zone is invisible
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{[^}]*transition:\s*none/);
    const js = await src("PreviewChrome.js");
    expect(js).toMatch(/this\.el\.dock\.inert = !s\.toolbar\.visible/);
  });

  test("one component for the page and Studio: both build PreviewChrome, neither keeps its own transport", async () => {
    const page = await src("PreviewPage.js");
    const studio = (await readFile(new URL("../src/client/components/OsStudioApp.js", import.meta.url), "utf8")) + (await readFile(new URL("../src/client/tabs/ProjectTab.js", import.meta.url), "utf8"));
    for (const text of [page, studio]) expect(text).toMatch(/new PreviewChrome\(\{/);
    expect(studio).not.toMatch(/studio-transport|data-scrub|ChromeHider/);
    expect(page).not.toMatch(/ChromeHider|sp-transport/);
    // every chrome action in Studio runs an app command (parity)
    for (const cmd of ["playPreview", "pausePreview", "stepPreview", "seekPreview", "ratePreview", "rangePreview", "guidesPreview", "qualityPreview", "audioPreview", "applyPreview", "fullscreenPreview", "sharePreview", "checkPreview"]) expect(studio).toMatch(new RegExp(`run\\((?:app|this)\\.${cmd}`));
  });
});

// Review 2026-12-10: in fullscreen the pinned scene strip covered the captions. Captions are never covered: a
// pinned panel lifts them above itself, in the link page and the Studio window alike (one chrome).
describe("captions stay clear of the pinned panels", () => {
  test("captionLift: the overlap with the highest pinned panel, in format pixels; nothing pinned over the picture, no lift", async () => {
    const { captionLift } = await import("../src/client/preview/PreviewChrome.js");
    const picture = { top: 100, bottom: 640 }; // 960 px wide picture of a 1920x1080 format: scale 0.5
    expect(captionLift({ picture, panels: [], scale: 0.5, height: 1080 })).toBe(0);
    expect(captionLift({ picture, panels: [{ top: 560, bottom: 620 }], scale: 0.5, height: 1080 })).toBe(160);
    expect(captionLift({ picture, panels: [{ top: 560, bottom: 620 }, { top: 470, bottom: 550 }], scale: 0.5, height: 1080 })).toBe(340);
    expect(captionLift({ picture, panels: [{ top: 700, bottom: 760 }], scale: 0.5, height: 1080 })).toBe(0); // below the picture
    expect(captionLift({ picture, panels: [{ top: 120, bottom: 640 }], scale: 0.5, height: 1080 })).toBe(540); // capped at half
  });

  test("the chrome lifts the captions while the strip is pinned and lowers them when it is unpinned", async () => {
    const { PreviewChrome, ChromeState } = await import("../src/client/preview/PreviewChrome.js");
    const lifts = [];
    const engine = { plan: { format: { width: 1920, height: 1080 } }, scale: 0.5, stage: { getBoundingClientRect: () => ({ top: 100, bottom: 640, height: 540 }) }, setCaptionLift: px => lifts.push(px) };
    const chrome = Object.create(PreviewChrome.prototype);
    chrome.engine = engine;
    chrome.model = new ChromeState({ key: "lift", storage: memoryStorage() });
    chrome.el = { strip: { getBoundingClientRect: () => ({ top: 520, bottom: 600, height: 80 }) }, bar: { getBoundingClientRect: () => ({ top: 606, bottom: 650, height: 44 }) } };
    expect(chrome.liftCaptions()).toBe(0);
    chrome.model.pin("scenes", true);
    expect(chrome.liftCaptions()).toBe(240);
    chrome.model.pin("toolbar", true);
    expect(chrome.liftCaptions()).toBe(240); // the strip is the higher one
    chrome.model.pin("scenes", false);
    expect(chrome.liftCaptions()).toBe(68);
    chrome.model.pin("toolbar", false);
    expect(chrome.liftCaptions()).toBe(0);
    expect(lifts).toEqual([0, 240, 240, 68, 0]);
    const s = await src("PreviewChrome.js");
    expect(s).toMatch(/paint\(s\) \{[\s\S]*?this\.scheduleLift\(\);\s*\}/); // every pin change re-measures
  });

  test("the engine raises only the caption overlays, and new ones mount raised", async () => {
    const { PreviewEngine } = await import("../src/client/preview/PreviewEngine.js");
    const e = Object.create(PreviewEngine.prototype);
    const overlay = (clipId, trackId, template) => ({ kind: "overlay", layer: { type: "overlay", clipId, trackId, template }, el: { style: {} } });
    const cap = overlay("c1", "captions", "caption-karaoke"), card = overlay("t1", "titles", "title-card");
    const media = { kind: "media", layer: { type: "media", clipId: "v1", trackId: "video" }, el: { style: {} }, box: { style: {} } };
    e.clips = new Map([["c1", cap], ["t1", card], ["v1", media]]);
    e.setCaptionLift(240);
    expect(cap.el.style.transform).toBe("translateY(-240px)");
    expect(card.el.style.transform).toBeUndefined();
    expect(media.el.style.transform).toBeUndefined();
    const late = overlay("c2", "captions", "caption-clean");
    e.liftOverlay(late);
    expect(late.el.style.transform).toBe("translateY(-240px)");
    e.setCaptionLift(0);
    expect(cap.el.style.transform).toBe("");
  });
});

// Go to a time ("paste a film time like 17:43.90 and have the preview seek there; manual seeking is
// hard"). The field reads the readout's own forms, seeks through the host's seek action (Studio's command; the page's
// engine.seek, which settles), and the link page keeps the time in its address (#t=17:43.90).
import * as Chrome from "../src/client/preview/PreviewChrome.js";

describe("go to a time", () => {
  test("parseFilmTime reads h:mm:ss.ff, m:ss.ff, m:ss, plain seconds and the readout copied whole", () => {
    const p = Chrome.parseFilmTime;
    expect(typeof p).toBe("function");
    expect(p("17:43.90")).toBeCloseTo(1063.9, 6);
    expect(p("  17:43.90 / 20:00.00 ")).toBeCloseTo(1063.9, 6); // the readout, copied as it is
    expect(p("1:02:03.5")).toBeCloseTo(3723.5, 6);
    expect(p("0:05")).toBe(5);
    expect(p("63:02.5")).toBeCloseTo(3782.5, 6); // the readout writes minutes past 59 without hours
    expect(p("1063.9")).toBeCloseTo(1063.9, 6);
    expect(p("1063.9s")).toBeCloseTo(1063.9, 6);
    expect(p("12,5")).toBe(12.5);
    expect(p(".5")).toBe(0.5);
    for (const bad of ["", "  ", "abc", "1:2:3:4", "1:60", "1:60:00", "-3", "1e3", "1:-2", "1::2", "17:43.90.1", null, undefined, {}]) expect(p(bad)).toBe(null);
  });

  test("gotoTime counts from the range's start, like the readout, and stays inside the range", () => {
    expect(Chrome.gotoTime("1:00", { from: 0, to: 300 })).toBe(60);
    expect(Chrome.gotoTime("1:00", { from: 30, to: 300 })).toBe(90);
    expect(Chrome.gotoTime("99:00", { from: 0, to: 300 })).toBe(300);
    expect(Chrome.gotoTime("nope", { from: 0, to: 300 })).toBe(null);
  });

  test("hashTime reads #t= in a link's address; G and Ctrl/Cmd+G open the field, nothing else does", () => {
    expect(Chrome.hashTime("#t=17:43.90")).toBeCloseTo(1063.9, 6);
    expect(Chrome.hashTime("#a=1&t=17%3A43.90")).toBeCloseTo(1063.9, 6);
    expect(Chrome.hashTime("#t=1063.9")).toBeCloseTo(1063.9, 6);
    for (const h of ["", "#", "#t=", "#t=x", "#at=5", "#t=%E0%A4%A"]) expect(Chrome.hashTime(h)).toBe(null);
    const k = Chrome.gotoKey;
    expect(k({ key: "g" })).toBe(true);
    expect(k({ key: "g", ctrlKey: true })).toBe(true);
    expect(k({ key: "G", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(k({ key: "g", metaKey: true })).toBe(true);
    expect(k({ key: "g", altKey: true })).toBe(false);
    expect(k({ key: "G", shiftKey: true })).toBe(false);
    expect(k({ key: "f" })).toBe(false);
  });

  function chromeWith({ from = 0, to = 1800, lastT = 0 } = {}) {
    const calls = [], gone = [], toasts = [], holds = [];
    const node = () => ({ hidden: false, value: "", attrs: {}, classes: new Set(), focused: 0, dataset: {},
      setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; }, focus() { this.focused++; }, select() {},
      classList: null, offsetWidth: 0 });
    const time = node(), goto = node();
    goto.hidden = true;
    goto.classList = { add: c => goto.classes.add(c), remove: c => goto.classes.delete(c) };
    const c = Object.assign(Object.create(Chrome.PreviewChrome.prototype), {
      el: { time, goto }, range: { from, to }, lastT, t: s => s, log: { info() {}, debug() {}, warn() {} },
      model: { hold: (n, r) => holds.push(["hold", n, r]), release: (n, r) => holds.push(["release", n, r]) },
      toast: text => toasts.push(text), onGoto: (t, label) => gone.push({ t, label }),
    });
    c.run = (id, input) => { calls.push({ id, input }); return Promise.resolve(); };
    return { c, calls, gone, toasts, holds, time, goto };
  }

  test("Enter seeks through the host's seek action (so it settles like any seek), closes the field and tells the host", async () => {
    const { c, calls, gone, holds, time, goto } = chromeWith({ lastT: 12.5 });
    expect(typeof c.openGoto).toBe("function");
    c.openGoto();
    expect(goto.hidden).toBe(false);
    expect(time.hidden).toBe(true);
    expect(goto.value).toBe("0:12.50"); // the time on screen, selected, so a paste replaces it
    expect(goto.focused).toBe(1);
    expect(holds[0]).toEqual(["hold", "toolbar", "goto"]); // the toolbar stays up while typing
    goto.value = "17:43.90";
    await c.submitGoto();
    expect(calls).toEqual([{ id: "seek", input: { t: 1063.9 } }]);
    expect(gone).toEqual([{ t: 1063.9, label: "17:43.90" }]);
    expect(goto.hidden).toBe(true);
    expect(time.hidden).toBe(false);
    expect(holds.at(-1)).toEqual(["release", "toolbar", "goto"]);
  });

  test("a time that does not read seeks nowhere: the field stays, is marked invalid, shakes and says what reads", () => {
    const { c, calls, gone, toasts, goto } = chromeWith();
    c.openGoto();
    goto.value = "seventeen";
    expect(c.submitGoto()).toBe(null);
    expect(calls).toEqual([]);
    expect(gone).toEqual([]);
    expect(goto.hidden).toBe(false);
    expect(goto.attrs["aria-invalid"]).toBe("true");
    expect(goto.classes.has("pc-shake")).toBe(true);
    expect(toasts[0]).toMatch(/17:43\.90/);
    goto.value = "0:07";
    c.submitGoto();
    expect(calls).toEqual([{ id: "seek", input: { t: 7 } }]);
    expect(toasts.at(-1)).toBe(""); // a good time clears the hint
    c.openGoto();
    goto.value = "x";
    c.submitGoto();
    c.closeGoto(); // Escape
    expect(goto.hidden).toBe(true);
    expect(goto.attrs["aria-invalid"]).toBeUndefined();
  });

  test("the readout opens the field, G/Ctrl+G is bound in the chrome and on the link page, and #t= opens the page there", async () => {
    const chrome = await src("PreviewChrome.js"), page = await src("PreviewPage.js"), css = await src("preview-chrome.css");
    expect(chrome).toMatch(/<button type="button" class="pc-time" data-pc-time[^>]*title="\$\{t\("Go to a time \(G\)/);
    expect(chrome).toMatch(/class="pc-goto" data-pc-goto hidden/);
    expect(chrome).toMatch(/on\(this\.el\.time, "click", \(\) => this\.openGoto\(\)\)/);
    expect(chrome).toMatch(/on\(this\.root, "keydown", e => \{\s*if \(!gotoKey\(e\)/);
    expect(chrome).toMatch(/G \$\{t\("go to a time"\)\}/); // in the scrubber's key help
    expect(page).toMatch(/if \(gotoKey\(e\)\) \{ e\.preventDefault\(\); chrome\.openGoto\(\); return; \}/);
    expect(page).toMatch(/onGoto: keepInAddress/);
    expect(page).toMatch(/history\.replaceState\(history\.state, "", `#t=\$\{label\}`\)/);
    expect(page).toMatch(/else if \(linkAt !== null\) await engine\.seek\(clampT\(engine\.range\.from \+ linkAt\)\)/);
    expect(page).toMatch(/addEventListener\("hashchange"/);
    for (const rule of ["button.pc-time:hover", "button.pc-time:active", ".pc-goto:focus", ".pc-goto[aria-invalid=\"true\"]", "@keyframes pc-shake"]) expect(css).toContain(rule);
  });
});

test("the More menu is never higher than the picture, so its first entry can be clicked in a small window", () => {
  const chrome = Object.create(Chrome.PreviewChrome.prototype), popup = { style: {} };
  chrome.root = { getBoundingClientRect: () => ({ right: 1070, bottom: 470, height: 470 }) };
  chrome.place(popup, { getBoundingClientRect: () => ({ right: 1000, top: 430 }) });
  expect(parseFloat(popup.style.insetBlockEnd) + parseFloat(popup.style.maxBlockSize)).toBeLessThanOrEqual(470);
});
