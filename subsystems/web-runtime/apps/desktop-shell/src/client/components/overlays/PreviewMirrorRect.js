/**
 * The one conversion from a box on the system overlay's page to the rectangle a compositor mirror
 * (DesktopWindowRpc.setPreviewMirror) is drawn at. Every caller that places a mirror over its own page uses it:
 * the workspace overview (OsWorkspaceOverview) and the dock's window preview (OsWindowPreview).
 *
 * The compositor draws a mirror in output-local logical pixels. The page's box is in its CSS pixels, which on a
 * fractionally scaled output are not logical pixels (seen 2026-12-16 at 125%: the system overlay has
 * devicePixelRatio 1.693, 1 CSS px = 0.847 logical px, so a box sent as-is was drawn 1.18x too large and pushed
 * down and right, spilling out of its frame). OsSystemOverlay.computeViewportScale() measures the page's CSS
 * pixels per logical pixel; the origin is the edges the compositor reserves before the page (logical pixels).
 *
 * The result is rounded inwards: a mirror never covers a pixel outside its box (its frame stays visible).
 */
import { cssPerLogicalOf, cssRectToLogical } from "../../CoordinateSpace.js";

/** CSS pixels per logical pixel from what the overlay measured; 1 when unknown or out of range (CoordinateSpace). */
export { cssPerLogicalOf };

/**
 * @param {{x?:number,y?:number,left?:number,top?:number,width:number,height:number}} box page CSS pixels
 * @param {{x?:number,y?:number}} origin the page's origin on the output, logical pixels
 * @param {number} cssPerLogical the page's CSS pixels per logical pixel
 * @returns {{x:number,y:number,width:number,height:number}} logical pixels, inside the box
 */
export function mirrorRect(box, origin = {}, cssPerLogical = 1) {
  return cssRectToLogical(box, { origin, cssPerLogical, round: "inward" });
}
