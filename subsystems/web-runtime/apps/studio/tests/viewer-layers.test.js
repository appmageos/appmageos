// The viewer's layer toggles (captions, music, voice, sfx, highlights, spark): live in the preview, not in the
// document, remembered per link with the pins (ChromeState), and hidden layers are left out of the frame.
import { test, expect } from "bun:test";
import { ChromeState } from "../src/client/preview/PreviewChrome.js";
import { stateAt, viewerLayer, VIEWER_LAYERS } from "../src/client/preview/FrameState.js";

const memory = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), m }; };

test("each layer and sound belongs to one toggle; the picture itself to none", () => {
  expect(VIEWER_LAYERS).toEqual(["captions", "music", "voice", "sfx", "highlights", "spark"]);
  expect(viewerLayer({ type: "overlay", trackId: "captions", template: "caption-karaoke" })).toBe("captions");
  expect(viewerLayer({ type: "overlay", trackId: "ov", template: "caption-clean" })).toBe("captions");
  expect(viewerLayer({ type: "overlay", trackId: "video", template: "highlight-mark" })).toBe("highlights");
  expect(viewerLayer({ type: "overlay", trackId: "gfx", template: "spark" })).toBe("spark");
  expect(viewerLayer({ type: "overlay", trackId: "gfx", template: "brand-lower-third" })).toBe(null);
  expect(viewerLayer({ type: "media", trackId: "video" })).toBe(null);
  expect(viewerLayer({ role: "narration" })).toBe("voice");
  expect(viewerLayer({ role: "music" })).toBe("music");
  expect(viewerLayer({ role: "sfx" })).toBe("sfx");
});

test("a hidden layer is not in the frame state (so it neither shows nor holds the frame back)", () => {
  const plan = { duration: 10, fps: 30, layers: [
    { clipId: "v", type: "overlay", trackId: "gfx", template: "brand-title", at: 0, duration: 10 },
    { clipId: "c", type: "overlay", trackId: "captions", template: "caption-karaoke", at: 0, duration: 10 },
  ] };
  expect(stateAt(plan, 1).layers.map(l => l.clipId)).toEqual(["v", "c"]);
  expect(stateAt(plan, 1, { hide: l => viewerLayer(l) === "captions" }).layers.map(l => l.clipId)).toEqual(["v"]);
});

test("the toggles are remembered per link, beside the pins", () => {
  const storage = memory();
  const a = new ChromeState({ key: "/p/one", storage });
  expect(a.savedLayers()).toBe(null);
  expect(a.rememberLayers({ captions: false, music: true, voice: true, sfx: false, highlights: true, spark: true })).toBe(true);
  expect(a.rememberLayers({ captions: false, music: true, voice: true, sfx: false, highlights: true, spark: true })).toBe(false);
  a.pin("toolbar", true);
  const again = new ChromeState({ key: "/p/one", storage });
  expect(again.savedLayers()).toEqual({ captions: false, sfx: false });
  expect(again.panels.toolbar.pinned).toBe(true);
  expect(new ChromeState({ key: "/p/two", storage }).savedLayers()).toBe(null);
  again.rememberLayers({ captions: true, sfx: true });
  expect(new ChromeState({ key: "/p/one", storage }).savedLayers()).toBe(null);
});
