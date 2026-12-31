// The wallpaper on the monitors that do not have the page (shell/src/outputs.rs). They show a plain native
// window with one picture, not a second web page: this draws the picture at each monitor's own size
// and sends it. Used by the desktop, the sign-in screen and the lock screen.
import { FADE_MS, WallpaperCrossfade, backgroundImageUrl, screenSizedUrl } from "./WallpaperCrossfade.js";

const JPEG_QUALITY = 0.9;

/**
 * Where a picture goes on a screen, in device pixels, as CSS places the desktop's own: a list of
 * {x, y, width, height}, more than one only for "tile".
 */
export function pictureRects(layout, picture, screen, scale = 1) {
  const [pw, ph] = [picture.width, picture.height];
  const at = (width, height) => [{ x: (screen.width - width) / 2, y: (screen.height - height) / 2, width, height }];
  if (!(pw > 0) || !(ph > 0)) return [];
  if (layout === "stretch") return [{ x: 0, y: 0, width: screen.width, height: screen.height }];
  if (layout === "center") return at(pw * scale, ph * scale);
  if (layout === "tile") {
    const rects = [];
    const [w, h] = [Math.max(pw * scale, 16), Math.max(ph * scale, 16)];
    for (let y = 0; y < screen.height; y += h) for (let x = 0; x < screen.width; x += w) rects.push({ x, y, width: w, height: h });
    return rects;
  }
  const fit = (layout === "contain" ? Math.min : Math.max)(screen.width / pw, screen.height / ph);
  const [rect] = at(pw * fit, ph * fit);
  // The side that must stay in the picture (DesktopWallpaperBackground.js).
  if (layout === "cover-top") rect.y = 0;
  else if (layout === "cover-bottom") rect.y = screen.height - rect.height;
  else if (layout === "cover-left") rect.x = 0;
  else if (layout === "cover-right") rect.x = screen.width - rect.width;
  return [rect];
}

/** A monitor's size in device pixels. */
export const devicePixels = (output) => ({ width: Math.max(1, Math.round(output.width * (output.scale || 1))), height: Math.max(1, Math.round(output.height * (output.scale || 1))) });

const dataOf = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

export class OutputBackdrops {
  /**
   * @param {object} options
   * @param {number} [options.shade] how much darker than the picture, 0 to 1, like the page's own
   * @param {() => void} [options.onChange] monitors were plugged in, removed or resized
   */
  constructor({ shade = 0, onChange = null } = {}) {
    this.shade = shade;
    this.onChange = onChange;
    this.wallpaper = null;
    this.token = 0;
    this.onOutputs = () => {
      this.draw(false);
      this.onChange?.();
    };
    window.addEventListener("appmage-outputs", this.onOutputs);
    this.post({ action: "list" });
  }

  get log() {
    return this._log || (this._log = new window.Logger(this.constructor.name));
  }

  /** Every monitor but the page's own. */
  others() {
    return (window.__appmageOutputs || []).filter((output) => !output.main);
  }

  post(message) {
    window.webkit?.messageHandlers?.backdrops?.postMessage(JSON.stringify(message));
  }

  /**
   * Shows a wallpaper: the CSS background the page shows (a picture, colour or gradient) without its shade,
   * and the layout it was made with.
   */
  show(background, layout = "cover") {
    if (!background) return;
    this.wallpaper = { background, layout };
    this.draw(true);
  }

  draw(changed) {
    const token = ++this.token;
    this.paintAll(token, changed).catch((error) => this.log.warn("Wallpaper not shown on another monitor", { error: error?.message }));
  }

  async paintAll(token, changed) {
    const outputs = this.others();
    if (!this.wallpaper || !outputs.length) return;
    const { background, layout } = this.wallpaper;
    const fadeMs = changed && !WallpaperCrossfade.prefersReducedMotion() ? FADE_MS : 0;
    const url = backgroundImageUrl(background);
    for (const output of outputs) {
      if (!url) {
        this.post({ action: "paint", output: output.name, css: background, fadeMs });
        continue;
      }
      const picture = await this.picture(url, output, layout);
      // A newer wallpaper or another set of monitors: that one draws them all.
      if (token !== this.token) return;
      this.post({ action: "paint", output: output.name, picture, fadeMs });
    }
  }

  async picture(url, output, layout) {
    const screen = devicePixels(output);
    const image = new Image();
    image.decoding = "async";
    // The desktop's URL carries its own screen's size.
    image.src = screenSizedUrl(url.replace(/([?&])w=\d+/u, "$1").replace(/[?&]$/u, ""), { width: output.width, height: output.height, dpr: output.scale || 1 });
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = screen.width;
    canvas.height = screen.height;
    const context = canvas.getContext("2d");
    context.fillStyle = "black";
    context.fillRect(0, 0, screen.width, screen.height);
    const size = { width: image.naturalWidth, height: image.naturalHeight };
    for (const r of pictureRects(layout, size, screen, output.scale || 1)) context.drawImage(image, r.x, r.y, r.width, r.height);
    if (this.shade) {
      context.globalAlpha = this.shade;
      context.fillRect(0, 0, screen.width, screen.height);
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    // The page keeps nothing: a 4K canvas is 32 MB.
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error("the picture could not be encoded");
    return dataOf(blob);
  }

  destroy() {
    window.removeEventListener("appmage-outputs", this.onOutputs);
    this.token += 1;
  }
}
