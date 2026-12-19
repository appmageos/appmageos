/**
 * Places a window-relative popup anchor in the transient host's own CSS pixels.
 *
 * Three pixel spaces meet here, and they are not the same size:
 * - the compositor's window origin is in logical pixels;
 * - the anchor rectangle is in the source page's CSS pixels;
 * - the overlay positions its card in its own CSS pixels.
 *
 * On a fractionally scaled output WebKitGTK does not give every web view the same CSS pixel
 * (seen live 2026-12-16 at 125%: the Browser in its own process has devicePixelRatio 2 and
 * 1 CSS px = 1 logical px; the system overlay has devicePixelRatio 1.693 and 1 CSS px =
 * 0.847 logical px). Both render to buffers at the output's device scale, so device pixels are
 * the common unit: a source CSS length is `length * sourceDpr / hostDpr` host CSS pixels.
 * Logical lengths (window origin, panel insets) become host CSS pixels through the host's
 * measured `cssPerLogical`. A side that reported nothing keeps the old 1:1 assumption.
 */
const positive = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

/** CSS-pixel ratio from the source page to the host page, through device pixels. */
export function sourceToHostRatio(sourceDpr, hostScale = {}) {
  const source = positive(sourceDpr);
  const host = positive(hostScale?.devicePixelRatio);
  return source && host ? source / host : 1;
}

/** Host CSS pixels per logical pixel, as the host measured it; 1 when unknown. */
export function hostCssPerLogical(hostScale = {}) {
  return positive(hostScale?.cssPerLogical) || 1;
}

/**
 * @param {{x:number,y:number}} origin window origin, logical pixels (compositor)
 * @param {{top?:number,left?:number}} insets edges reserved before the host's viewport, logical pixels
 * @param {{x:number,y:number,width:number,height:number}} rect anchor in the source page's CSS pixels
 * @param {number} [sourceDpr] the source page's devicePixelRatio
 * @param {{devicePixelRatio?:number, cssPerLogical?:number}} [hostScale] what the host reported
 */
export function windowAnchorInHost({ origin = {}, insets = {}, rect = {}, sourceDpr, hostScale } = {}) {
  const ratio = sourceToHostRatio(sourceDpr, hostScale);
  const perLogical = hostCssPerLogical(hostScale);
  const num = value => Number(value) || 0;
  return {
    x: (num(origin.x) - num(insets.left)) * perLogical + num(rect.x) * ratio,
    y: (num(origin.y) - num(insets.top)) * perLogical + num(rect.y) * ratio,
    width: Math.max(0, num(rect.width) * ratio),
    height: Math.max(0, num(rect.height) * ratio)
  };
}
