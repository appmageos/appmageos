// Safe area for overlays drawn over a screen recording: how much of each frame edge the recorded desktop's own
// chrome (the top panel with its status area and dock, or a panel on another edge) covers, through the clip's
// framing and camera. Labels and badges sit inside it, so a speed badge never lands on the panel's clock and
// meters (readiness reel, 2026-12-09). Pure; computed by the compiler for every overlay over a take clip and given
// to the page as `studio.frame.safe` {top, bottom, left, right} (fractions of the frame; absent sides are 0).
import { cameraAt } from "./CameraPlanner.js";

const r3 = v => Math.round(v * 1000) / 1000;
const clamp01 = v => Math.min(1, Math.max(0, v));
const EDGES = ["top", "bottom", "left", "right"];

/** The panel a take shows: AppMageOS's default panel is 48 logical pixels; 56 keeps its shadow and glow out too. */
export const DEFAULT_PANEL = 56;

/**
 * The desktop chrome of a take: {edge, size} (logical pixels). A take that recorded its panel (`take.chrome`) says
 * so; otherwise the panel edge the shot runner saw (`panel` on cursor marks) at the default size, on top.
 */
export function takeChrome(take) {
  if (EDGES.includes(take?.chrome?.edge) && take.chrome.size > 0) return { edge: take.chrome.edge, size: take.chrome.size };
  const marked = (take?.markList ?? []).map(m => m.data?.panel).find(p => EDGES.includes(p));
  return { edge: marked ?? "top", size: DEFAULT_PANEL };
}

/** Where the recorded picture sits in the frame (fractions): the clip's box, fitted by contain or cover. */
function pictureRect(layer, format, source) {
  const box = layer.motion?.box ?? { x: 0, y: 0, w: 1, h: 1 };
  const a = source.width / source.height, b = (box.w * format.width) / (box.h * format.height);
  if (layer.fit === "cover" || Math.abs(a / b - 1) < 0.01) return { x: box.x, y: box.y, w: box.w, h: box.h, cropX: layer.fit === "cover" && a > b ? b / a : 1, cropY: layer.fit === "cover" && a < b ? a / b : 1 };
  if (a > b) { const h = box.h * b / a; return { x: box.x, y: box.y + (box.h - h) / 2, w: box.w, h, cropX: 1, cropY: 1 }; }
  const w = box.w * a / b;
  return { x: box.x + (box.w - w) / 2, y: box.y, w, h: box.h, cropX: 1, cropY: 1 };
}

/**
 * How far into the frame the take's chrome reaches on each side while `layer` (a media layer of a take) is shown
 * from `from` to `to` (timeline seconds), the camera moving as it does. Null when the clip is staged (a device on
 * a backdrop: the frame's corners are backdrop) or is not a take.
 */
export function chromeInsets({ layer, asset, format, from, to, step = 0.1 }) {
  const take = asset?.facts?.take;
  if (!take || layer.stage) return null;
  const src = String(take.source ?? "screen");
  const output = (src.startsWith("screen:") ? take.outputs?.find(o => o.name === src.slice(7)) : null) ?? take.outputs?.[0];
  const source = output?.width > 0 ? output : asset.facts?.width > 0 ? { width: asset.facts.width, height: asset.facts.height } : null;
  if (!source) return null;
  const { edge, size } = takeChrome(take);
  const band = size / (edge === "left" || edge === "right" ? source.width : source.height); // fraction of the take
  const pic = pictureRect(layer, format, source);
  const out = { top: 0, bottom: 0, left: 0, right: 0 };
  for (let t = from; t <= to + 1e-6; t += step) {
    const cam = cameraAt(layer.motion?.camera ?? [], t - layer.at);
    const z = Math.max(1, cam.zoom ?? 1);
    // the part of the take in view (fractions), after a cover crop
    const hw = 0.5 / z * pic.cropX, hh = 0.5 / z * pic.cropY;
    const vx0 = (cam.x ?? 0.5) - hw, vx1 = (cam.x ?? 0.5) + hw, vy0 = (cam.y ?? 0.5) - hh, vy1 = (cam.y ?? 0.5) + hh;
    let inset = 0;
    if (edge === "top") { const v = clamp01((band - vy0) / (vy1 - vy0)); inset = v > 0 ? pic.y + pic.h * v : 0; }
    if (edge === "bottom") { const v = clamp01((vy1 - (1 - band)) / (vy1 - vy0)); inset = v > 0 ? 1 - (pic.y + pic.h) + pic.h * v : 0; }
    if (edge === "left") { const v = clamp01((band - vx0) / (vx1 - vx0)); inset = v > 0 ? pic.x + pic.w * v : 0; }
    if (edge === "right") { const v = clamp01((vx1 - (1 - band)) / (vx1 - vx0)); inset = v > 0 ? 1 - (pic.x + pic.w) + pic.w * v : 0; }
    out[edge] = Math.max(out[edge], inset);
  }
  return out;
}

/**
 * Gives each overlay the safe area of the take clip under it (the media layer it overlaps most, the upper one on
 * a tie): `layer.safe` {top, bottom, left, right}, only when the chrome is in view.
 */
export function applySafeAreas(layers, assets, format) {
  const byMedia = new Map([...assets.values()].filter(a => a.media).map(a => [a.media, a]));
  const media = layers.filter(l => l.type === "media");
  for (const o of layers.filter(l => l.type === "overlay")) {
    let host = null, best = 0;
    for (const m of media) {
      const overlap = Math.min(o.at + o.duration, m.at + m.duration) - Math.max(o.at, m.at);
      if (overlap > best + 1e-6 || (host && Math.abs(overlap - best) <= 1e-6 && m.trackIndex > host.trackIndex && overlap > 0)) { host = m; best = overlap; }
    }
    if (!host || best <= 0) continue;
    const insets = chromeInsets({ layer: host, asset: byMedia.get(host.media), format, from: Math.max(o.at, host.at), to: Math.min(o.at + o.duration, host.at + host.duration) });
    if (!insets) continue;
    const safe = Object.fromEntries(EDGES.filter(k => insets[k] > 0.001).map(k => [k, r3(insets[k])]));
    if (Object.keys(safe).length) o.safe = safe;
  }
  return layers;
}
