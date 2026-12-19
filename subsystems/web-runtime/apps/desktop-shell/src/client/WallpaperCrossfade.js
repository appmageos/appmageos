// Changes the desktop picture without a stall (themes spec §4.1).
//
// Follow theme changes the picture every few minutes, so a change must never cost a frame. Setting
// a new CSS background used to make WebKit fetch and decode a 3840 px picture on the main thread
// at paint time (seconds on a slow disk or CPU), and the old picture vanished before the new one
// was ready. Now:
//   - theme pictures are asked for at the screen's size (?w=, one of SCREEN_WIDTHS; the server
//     makes that copy once), so a 1080p screen decodes a quarter of the pixels;
//   - the picture is fetched and decoded off the main thread (HTMLImageElement.decode()) while the
//     old one stays on screen, and the decoded image is kept referenced so it is not decoded again;
//   - then it fades in over the old one (opacity only, composited), or appears at once when motion
//     is reduced (the person's setting or the system's);
//   - the next picture is fetched ahead at low priority, so the next change reads from the cache.

/** Same as the server's SCREEN_WIDTHS (helpers/theme-thumbnails.js). */
export const SCREEN_WIDTHS = Object.freeze([1280, 1920, 2560]);
/** How long the new picture takes to fade in. */
export const FADE_MS = 1200;
const PREFETCH_DELAY_MS = 15_000;

/**
 * A theme picture's URL at the screen's size: the smallest SCREEN_WIDTHS entry that covers the
 * output (a 16:9 picture "cover"-fitted), or the URL as it is (not a theme picture, or a screen
 * wider than every copy).
 */
export function screenSizedUrl(url, { width = 1920, height = 1080, dpr = 1 } = {}) {
  if (typeof url !== "string" || !url.startsWith("/assets/themes/") || /[?&](thumb|w)=/u.test(url)) return url;
  const needed = Math.ceil(Math.max(width, height * (16 / 9)) * (dpr || 1));
  const fit = SCREEN_WIDTHS.find((w) => w >= needed);
  if (!fit) return url;
  return `${url}${url.includes("?") ? "&" : "?"}w=${fit}`;
}

/** The picture URL inside a CSS background value, or null for a colour or gradient. */
export function backgroundImageUrl(background) {
  const match = /url\((['"]?)([^'")]+)\1\)/u.exec(String(background || ""));
  return match ? match[2] : null;
}

// Desktop icon labels stay readable on any wallpaper (themes spec §4.1): the shown picture's
// tone, from its measured brightness, picks the label treatment (OsDesktopRoot CSS,
// [data-wallpaper-tone]). Same threshold as the theme manifests' `tone` (mean luma 0.5).
export const LIGHT_TONE_MIN = 0.5;
const SAMPLE_W = 32;
const SAMPLE_H = 18;

/** Mean luma (0..1) of packed RGBA pixels. */
export function meanLuma(rgba) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    sum += (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    n += 1;
  }
  return n ? sum / n : 0;
}

/** "light" or "dark" for a luma. */
export const toneOfLuma = (luma) => (luma >= LIGHT_TONE_MIN ? "light" : "dark");

/** The tone of a colour or gradient (the mean of its #hex / rgb() stops), or null when none is found. */
export function toneOfPaint(css) {
  const lumas = [];
  for (const m of String(css || "").matchAll(/#([0-9a-f]{3}|[0-9a-f]{6})\b|rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/giu)) {
    let r; let g; let b;
    if (m[1]) {
      const hex = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
      [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    } else {
      [r, g, b] = [m[2], m[3], m[4]].map(Number);
    }
    lumas.push((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255);
  }
  return lumas.length ? toneOfLuma(lumas.reduce((a, v) => a + v, 0) / lumas.length) : null;
}

/** The tone of a decoded picture, measured on a 32 x 18 copy (one small draw; never the full picture). */
export function toneOfImage(image) {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE_W;
    canvas.height = SAMPLE_H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, SAMPLE_W, SAMPLE_H);
    return toneOfLuma(meanLuma(ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data));
  } catch {
    return null; // not decoded, or not ours to read: keep the current treatment
  }
}

export class WallpaperCrossfade {
  /**
   * @param {object} options
   * @param {() => HTMLElement|null} options.base the wallpaper layer
   * @param {() => boolean} [options.reducedMotion]
   * @param {(tone: "light"|"dark") => void} [options.onTone] the shown wallpaper's tone, as it shows
   */
  constructor({ base, reducedMotion = null, onTone = null } = {}) {
    this.base = base;
    this.onTone = onTone;
    this.reducedMotion = reducedMotion || WallpaperCrossfade.prefersReducedMotion;
    this.token = 0;
    this.kept = null;
    this.prefetchTimer = null;
  }

  get log() {
    return this._log || (this._log = new window.Logger(this.constructor.name));
  }

  static prefersReducedMotion() {
    if (document.documentElement?.dataset?.reducedMotion === "true") return true;
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  }

  /**
   * Shows a CSS background: decodes its picture first (the old one stays), then fades it in.
   * A newer call wins over one still decoding. Resolves true when this background is on screen.
   */
  async show(background) {
    const layer = this.base();
    if (!layer || !background) return false;
    const token = ++this.token;
    const url = backgroundImageUrl(background);
    let tone = url ? null : toneOfPaint(background);
    if (url) {
      const image = new Image();
      image.decoding = "async";
      image.src = url;
      try {
        await image.decode();
      } catch (error) {
        // Still shown: the CSS background loads it the slow way rather than not at all.
        this.log.warn("Wallpaper picture could not be decoded ahead", { url, error: error?.message });
      }
      if (token !== this.token) return false;
      this.kept = image; // keeps the decoded picture referenced while it is on screen
      tone = toneOfImage(image);
    }
    // The labels change with the picture, as it starts to show.
    if (tone) this.onTone?.(tone);
    if (this.reducedMotion() || !layer.parentNode) {
      this.apply(layer, background);
      return true;
    }
    const fade = this.fadeLayer(layer);
    fade.style.transition = "none";
    fade.style.opacity = "0";
    fade.style.setProperty("background", background, "important");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (token !== this.token) return false;
    fade.style.transition = `opacity ${FADE_MS}ms var(--os-motion-easing-standard, ease)`;
    fade.style.opacity = "1";
    await new Promise((resolve) => setTimeout(resolve, FADE_MS + 50));
    if (token !== this.token) return false;
    this.apply(layer, background);
    fade.style.transition = "none";
    fade.style.opacity = "0";
    return true;
  }

  apply(layer, background) {
    layer.style.setProperty("background", background, "important");
    layer.style.setProperty("opacity", "1", "important");
  }

  /** The one layer above the wallpaper the new picture fades in on. */
  fadeLayer(layer) {
    let fade = layer.parentNode.querySelector(":scope > .os-wallpaper-fade");
    if (!fade) {
      fade = document.createElement("div");
      fade.className = "os-wallpaper-fade";
      fade.setAttribute("aria-hidden", "true");
      Object.assign(fade.style, { position: "absolute", inset: "0", zIndex: "1", pointerEvents: "none", opacity: "0", willChange: "opacity" });
      layer.after(fade);
    }
    return fade;
  }

  /** Fetches the next picture ahead, at low priority and after a pause, so it is cached when due. */
  prefetch(url) {
    clearTimeout(this.prefetchTimer);
    if (!url) return;
    this.prefetchTimer = setTimeout(() => {
      fetch(url, { priority: "low", credentials: "same-origin" }).then((res) => res.arrayBuffer()).catch(() => {});
    }, PREFETCH_DELAY_MS);
  }

  destroy() {
    clearTimeout(this.prefetchTimer);
    this.token += 1;
    this.kept = null;
  }
}
