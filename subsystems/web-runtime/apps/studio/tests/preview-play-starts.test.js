// Play starts the picture also when the sound system does not answer (right after signing in, or without a device).
import { test, expect } from "bun:test";
import { PreviewClock } from "../src/client/preview/PreviewClock.js";
import { PreviewEngine } from "../src/client/preview/PreviewEngine.js";

globalThis.requestAnimationFrame ??= () => 0;
globalThis.cancelAnimationFrame ??= () => {};

function engine({ mix, audioContext } = {}) {
  const warned = [];
  const it = Object.assign(Object.create(PreviewEngine.prototype), {
    clock: new PreviewClock(), range: { from: 0, to: 10 }, stats: {}, plan: { fps: 30 }, preparing: null, mix, audioContext,
    log: { warn: text => warned.push(text) }, emit() {}, warned,
  });
  return it;
}
const never = () => new Promise(() => {});

test("the picture starts without a sound that never becomes ready", async () => {
  for (const parts of [{ audioContext: { resume: never } }, { mix: { play: never, pause() {} } }]) {
    const it = engine(parts);
    await it.play();
    expect(it.clock.playing).toBe(true);
    expect(it.warned).toEqual(["the sound is not ready yet, the picture starts without it"]);
  }
});

test("a sound that is refused, or ready at once, holds nothing up", async () => {
  const refused = engine({ audioContext: { resume: async () => { throw new Error("no"); } } });
  await refused.play();
  expect(refused.clock.playing).toBe(true);
  const ready = engine({ audioContext: { resume: async () => {} }, mix: { play: async () => {}, pause() {} } });
  await ready.play();
  expect([ready.clock.playing, ready.warned]).toEqual([true, []]);
});

test("Play pressed again while the sound starts stops it: the picture does not start afterwards", async () => {
  let paused = 0;
  const it = engine({ mix: { play: never, pause() { paused += 1; } } });
  const first = it.toggle();
  it.toggle();
  await first;
  expect([it.clock.playing, paused]).toEqual([false, 1]);
});

test("a mix that does not start holds the picture nowhere, and joins at the picture's time when it comes", async () => {
  let now = 0, come;
  const mix = { paused: false, seeking: false, readyState: 4, currentTime: 0, pause() {}, play: () => new Promise(resolve => { come = resolve; }) };
  const it = engine({ mix });
  it.clock = new PreviewClock({ now: () => now });
  it.clock.master = { time: () => it.mixTime() };
  await it.play();
  now = 3;
  expect(it.clock.time()).toBe(3);
  come();
  await Promise.resolve(); await Promise.resolve();
  expect(mix.currentTime).toBe(3);
  mix.currentTime = 3.5; // from now on the picture follows the sound again
  expect(it.clock.time()).toBe(3.5);
});

test("the sound's two parts are both asked for within the click, and the state says that it starts", async () => {
  const asked = [];
  const it = engine({ mix: { play() { asked.push("mix"); return never(); }, pause() {} }, audioContext: { resume() { asked.push("context"); return never(); } } });
  const first = it.play();
  expect(asked).toEqual(["mix", "context"]);
  expect(Boolean(it.starting)).toBe(true);
  const began = performance.now();
  await first;
  expect(performance.now() - began).toBeLessThan(2500);
  expect([it.clock.playing, it.starting]).toEqual([true, null]);
});

test("the button and the space key stop a start, and a hidden tab does too", async () => {
  const { TabPause } = await import("../src/client/preview/TabPause.js");
  const { readFile } = await import("node:fs/promises");
  const it = engine({ mix: { play: never, pause() {} } });
  const first = it.play();
  const tab = new TabPause({ engine: it, doc: { visibilityState: "hidden" }, storage: { getItem: () => null } });
  tab.sync();
  await first;
  expect([it.clock.playing, tab.resume]).toEqual([false, true]);
  const read = file => readFile(new URL(`../src/client/${file}`, import.meta.url), "utf8");
  expect(await read("components/OsStudioApp.js")).toContain("preview?.starting ? this.pausePreview()");
  expect(await read("preview/PreviewChrome.js")).toContain("s.playing || s.starting");
});
