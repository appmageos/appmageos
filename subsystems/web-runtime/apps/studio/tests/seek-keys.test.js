// Request 2026-12-11: seek the preview with arrow keys and modifiers, like a video player.
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { seekKey } from "../src/client/preview/SeekKeys.js";
import { OsStudioApp } from "../src/client/components/OsStudioApp.js";

const at = { t: 30, from: 0, to: 100, scenes: [{ start: 0, end: 20 }, { start: 20, end: 50 }, { start: 50, end: 100 }] };
const k = (key, mods = {}) => seekKey({ key, ...mods }, at);

describe("preview seek keys", () => {
  test("arrows move 5 s, Shift 1 s, clamped to the range", () => {
    expect(k("ArrowLeft")).toEqual({ seek: 25 });
    expect(k("ArrowRight")).toEqual({ seek: 35 });
    expect(k("ArrowLeft", { shiftKey: true })).toEqual({ seek: 29 });
    expect(k("ArrowRight", { shiftKey: true })).toEqual({ seek: 31 });
    expect(seekKey({ key: "ArrowLeft" }, { ...at, t: 2 })).toEqual({ seek: 0 });
    expect(seekKey({ key: "ArrowRight" }, { ...at, t: 98 })).toEqual({ seek: 100 });
  });
  test("Ctrl/Cmd + arrows and up/down jump scenes; previous restarts the scene first", () => {
    expect(k("ArrowRight", { ctrlKey: true })).toEqual({ seek: 50 });
    expect(k("ArrowRight", { metaKey: true })).toEqual({ seek: 50 });
    expect(k("ArrowDown")).toEqual({ seek: 50 });
    expect(k("ArrowLeft", { ctrlKey: true })).toEqual({ seek: 20 }); // 10 s into the scene: its start
    expect(k("ArrowUp")).toEqual({ seek: 20 });
    expect(seekKey({ key: "ArrowUp" }, { ...at, t: 20.5 })).toEqual({ seek: 0 }); // just started: the scene before
    expect(seekKey({ key: "ArrowDown" }, { ...at, t: 60 })).toEqual({ seek: 100 });
  });
  test("comma/period step one frame; digits jump to a tenth of the range; Alt and other keys are left alone", () => {
    expect(k(",")).toEqual({ step: -1 });
    expect(k(".")).toEqual({ step: 1 });
    expect(k("0")).toEqual({ seek: 0 });
    expect(k("5")).toEqual({ seek: 50 });
    expect(k("ArrowLeft", { altKey: true })).toBeNull();
    expect(k("x")).toBeNull();
    expect(k("5", { ctrlKey: true })).toBeNull();
  });
  test("the link page and the scrubber both use seekKey", async () => {
    const page = await readFile(new URL("../src/client/preview/PreviewPage.js", import.meta.url), "utf8");
    const chrome = await readFile(new URL("../src/client/preview/PreviewChrome.js", import.meta.url), "utf8");
    expect(page).toMatch(/seekKey\(e, \{ t: engine\.clock\.time\(\)/);
    expect(chrome).toMatch(/const move = seekKey\(e, \{ t: this\.engine\?\.clock\?\.time\(\)/);
  });
  test("Shift+→ pressed twice before the first picture is there goes two seconds on", () => {
    const keys = new Map(), app = Object.create(OsStudioApp.prototype);
    let asked = 0; // the engine's clock is at the time asked for; `t` stays at the picture on the screen
    Object.defineProperties(app, {
      seekPreview: { value: async ({ t }) => { asked = t; } }, t: { value: key => key }, log: { value: { warn() {}, debug() {} } },
      registerHotkey: { value: (name, _combo, _label, run) => { keys.set(name, run); return () => {}; } },
      sessions: { value: new Map([["trip", { preview: { t: 0, clock: { time: () => asked, playing: false } } }]]) }, shownId: { value: "trip" },
    });
    app.registerPreviewKeys();
    keys.get("preview-fwd-1s")(); keys.get("preview-fwd-1s")();
    expect(asked).toBe(2);
    keys.get("preview-back-1s")();
    expect(asked).toBe(1);
  });
});
