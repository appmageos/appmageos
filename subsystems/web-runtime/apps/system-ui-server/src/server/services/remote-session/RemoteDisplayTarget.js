const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export default class RemoteDisplayTarget {
  static normalize(input = {}) {
    const cssWidth = clampInt(input.cssWidth ?? input.width, MIN_WIDTH, MAX_WIDTH, 1280);
    const cssHeight = clampInt(input.cssHeight ?? input.height, MIN_HEIGHT, MAX_HEIGHT, 720);
    const devicePixelRatio = Math.max(0.5, Math.min(4, Number(input.devicePixelRatio) || 1));
    const preferredFps = clampInt(input.preferredFps, 15, 120, 60);
    const maxVideoWidth = clampInt(input.maxVideoWidth, MIN_WIDTH, MAX_WIDTH, 1920);
    const maxVideoHeight = clampInt(input.maxVideoHeight, MIN_HEIGHT, MAX_HEIGHT, 1080);

    const nativeWidth = Math.min(maxVideoWidth, Math.round(cssWidth * devicePixelRatio));
    const nativeHeight = Math.min(maxVideoHeight, Math.round(cssHeight * devicePixelRatio));

    return {
      cssWidth,
      cssHeight,
      width: cssWidth,
      height: cssHeight,
      devicePixelRatio,
      nativeWidth,
      nativeHeight,
      maxVideoWidth,
      maxVideoHeight,
      preferredFps,
      orientation: input.orientation === "portrait" ? "portrait" : "landscape",
      fullscreen: Boolean(input.fullscreen),
      touch: Boolean(input.touch),
      pointer: input.pointer === "coarse" ? "coarse" : "fine",
      dpi: clampInt(input.dpi, 48, 384, 96)
    };
  }

  static resizeClassChanged(previous, next) {
    if (!previous || !next) return true;
    const widthDelta = Math.abs(Number(previous.cssWidth) - Number(next.cssWidth));
    const heightDelta = Math.abs(Number(previous.cssHeight) - Number(next.cssHeight));
    return widthDelta >= 64 || heightDelta >= 64 || previous.orientation !== next.orientation;
  }
}
