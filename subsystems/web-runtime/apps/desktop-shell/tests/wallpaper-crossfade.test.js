// The desktop changes its picture without a stall (themes spec §4.1): a theme picture is asked for at
// the screen's size, decoded before it shows while the old one stays, faded in (or shown at once with
// reduced motion), and a newer change wins over one still decoding.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCREEN_WIDTHS, WallpaperCrossfade, backgroundImageUrl, screenSizedUrl } from "../src/client/WallpaperCrossfade.js";
import { SCREEN_WIDTHS as SERVER_WIDTHS } from "../../system-ui-server/src/server/helpers/theme-thumbnails.js";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test("a theme picture is asked for at the screen's size; anything else is left alone", () => {
  assert.deepEqual([...SCREEN_WIDTHS], [...SERVER_WIDTHS], "the client asks only for widths the server makes");
  const pic = "/assets/themes/orion/wallpapers/orion-wave.webp?v=abc";
  assert.equal(screenSizedUrl(pic, { width: 1920, height: 1080, dpr: 1 }), `${pic}&w=1920`);
  assert.equal(screenSizedUrl(pic, { width: 1366, height: 768, dpr: 1 }), `${pic}&w=1920`);
  assert.equal(screenSizedUrl(pic, { width: 1280, height: 720, dpr: 1 }), `${pic}&w=1280`);
  assert.equal(screenSizedUrl(pic, { width: 1280, height: 1024, dpr: 1 }), `${pic}&w=1920`, "a 5:4 screen crops the sides: a wider copy");
  assert.equal(screenSizedUrl(pic, { width: 2560, height: 1440, dpr: 2 }), pic, "a HiDPI screen gets the original");
  assert.equal(screenSizedUrl("/assets/current-desktop-wallpaper.jpg", {}), "/assets/current-desktop-wallpaper.jpg");
  assert.equal(screenSizedUrl("#123456", {}), "#123456");
  assert.equal(backgroundImageUrl("url('/a.webp?w=1920') center/cover no-repeat"), "/a.webp?w=1920");
  assert.equal(backgroundImageUrl("linear-gradient(red, blue)"), null);
});

function fakeDom({ reduced = false } = {}) {
  const decodes = [];
  const made = [];
  const style = () => {
    const values = {};
    return { values, setProperty: (k, v) => { values[k] = v; }, get background() { return values.background; } };
  };
  const base = { style: style(), after(el) { made.push(el); } };
  base.parentNode = { querySelector: () => made[0] || null };
  globalThis.window = { Logger: class { warn() {} info() {} }, matchMedia: () => ({ matches: reduced }) };
  globalThis.document = { documentElement: { dataset: {} }, createElement: () => ({ style: style(), setAttribute() {} }) };
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.Image = class {
    decode() { return new Promise((resolve) => decodes.push({ src: this.src, resolve })); }
  };
  return { base, decodes, made };
}

test("the picture is decoded before it shows; the old one stays until then; a newer change wins", async () => {
  const { base, decodes } = fakeDom({ reduced: true });
  base.style.setProperty("background", "url('/old.webp')");
  const fade = new WallpaperCrossfade({ base: () => base });
  const first = fade.show("url('/one.webp') center/cover no-repeat");
  await tick();
  assert.equal(decodes[0].src, "/one.webp");
  assert.equal(base.style.background, "url('/old.webp')", "nothing changes while it decodes");
  const second = fade.show("url('/two.webp') center/cover no-repeat");
  await tick();
  decodes[0].resolve();
  decodes[1].resolve();
  assert.equal(await first, false, "the older change gives way");
  assert.equal(await second, true);
  assert.equal(base.style.background, "url('/two.webp') center/cover no-repeat", "reduced motion: shown at once, no fade");
  assert.equal(fade.kept.src, "/two.webp", "the decoded picture stays referenced");
});

test("with motion, the new picture fades in on its own layer, then becomes the wallpaper", async () => {
  const { base, decodes, made } = fakeDom({ reduced: false });
  const fade = new WallpaperCrossfade({ base: () => base });
  const shown = fade.show("url('/one.webp') center/cover no-repeat");
  await tick();
  decodes[0].resolve();
  await tick(30);
  assert.equal(made.length, 1, "one fade layer above the wallpaper");
  assert.equal(made[0].style.opacity, "1");
  assert.match(made[0].style.transition, /^opacity 1200ms/u, "opacity only: composited, no repaint of the picture");
  assert.equal(await shown, true);
  assert.equal(base.style.background, "url('/one.webp') center/cover no-repeat");
  assert.equal(made[0].style.opacity, "0");
});

test("the desktop and lock screen use it; no CSS background transition under the fade", () => {
  const source = fs.readFileSync(path.join(appRoot, "src/client/components/desktop/OsDesktopRoot.js"), "utf8");
  assert.match(source, /this\.wallpaperFade\.show\(backgroundStyle\)/u);
  assert.match(source, /screenSizedUrl\(bg, screen\)/u);
  assert.doesNotMatch(source, /transition: background-image/u, "a background-image transition repaints the full picture under the fade");
  const lock = fs.readFileSync(path.join(appRoot, "src/client/components/lock/OsLockScreen.js"), "utf8");
  assert.match(lock, /await image\.decode\(\)/u, "the lock screen decodes before it shows too");
});

// Desktop icon labels stay readable on any wallpaper: the shown picture's measured
// tone picks a dark or light label treatment (a soft pill and halo), from the shell's own tokens.
test("the shown picture's measured tone picks the label treatment; colours and gradients too", async () => {
  const { meanLuma, toneOfLuma, toneOfPaint, toneOfImage, LIGHT_TONE_MIN } = await import("../src/client/WallpaperCrossfade.js");
  assert.equal(LIGHT_TONE_MIN, 0.5, "the same threshold the theme manifests' tone uses");
  assert.equal(toneOfLuma(meanLuma(new Uint8ClampedArray([250, 245, 235, 255, 240, 230, 220, 255]))), "light");
  assert.equal(toneOfLuma(meanLuma(new Uint8ClampedArray([20, 10, 40, 255, 30, 30, 60, 255]))), "dark");
  assert.equal(toneOfPaint("#f5f5f5"), "light");
  assert.equal(toneOfPaint("#1e1e2e"), "dark");
  assert.equal(toneOfPaint("linear-gradient(135deg, #3a1c71 0%, #d76d77 50%, #ffaf7b 100%)"), "dark");
  assert.equal(toneOfPaint("rgb(250, 250, 250)"), "light");
  assert.equal(toneOfPaint("var(--x)"), null);

  // A decoded picture is measured on a 32 x 18 copy: one small draw, never the full picture.
  const draws = [];
  globalThis.document = { documentElement: { dataset: {} }, createElement: () => ({ getContext: () => ({
    drawImage: (img, x, y, w, h) => draws.push([w, h]),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(240) }),
  }) }) };
  assert.equal(toneOfImage({}), "light");
  assert.deepEqual(draws, [[32, 18]]);
  globalThis.document.createElement = () => ({ getContext: () => { throw new Error("tainted"); } });
  assert.equal(toneOfImage({}), null, "unreadable: the current treatment stays");
});

test("show() reports the tone as the picture starts to show; the desktop styles labels from it", async () => {
  const { base, decodes } = fakeDom({ reduced: true });
  globalThis.document.createElement = () => ({ getContext: () => ({ drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(235) }) }) });
  const tones = [];
  const fade = new WallpaperCrossfade({ base: () => base, onTone: (t) => tones.push(t) });
  const shown = fade.show("url('/light.webp') center/cover no-repeat");
  await tick();
  assert.deepEqual(tones, [], "not before the picture is decoded");
  decodes[0].resolve();
  await shown;
  assert.deepEqual(tones, ["light"]);
  await fade.show("#101018");
  assert.deepEqual(tones, ["light", "dark"]);

  const source = fs.readFileSync(path.join(appRoot, "src/client/components/desktop/OsDesktopRoot.js"), "utf8");
  assert.match(source, /desktop\.dataset\.wallpaperTone = tone/u);
  const css = source.slice(source.indexOf(".os-desktop {\n    --os-desktop-label-color"));
  assert.match(css, /\.os-desktop\[data-wallpaper-tone="light"\] \{[^}]*--os-desktop-label-color: #15161c/u, "dark text on a light picture");
  assert.match(css, /\.os-desktop \.os-desktop-canvas \.desktop-icon > span \{[^}]*color: var\(--os-desktop-label-color\)[^}]*background: var\(--os-desktop-label-backdrop\)/u, "a soft pill behind every label");
});
