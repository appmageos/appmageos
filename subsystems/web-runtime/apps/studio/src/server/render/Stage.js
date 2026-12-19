// Stage filters (STUDIO-backdrop): a resolved stage (engine/StageSchema.js) -> ffmpeg filter graph lines for one
// staged clip. Pure: FfmpegGraph calls `stageChain` for a layer with `stage`, and the exact graph is unit-tested.
//
// Per clip, all in one chain:
//   1. the recording is fitted to the screen size with rounded corners (FfmpegGraph's own layer chain, so the
//      clip's camera and effects still apply inside the screen);
//   2. it is placed in a device body (laptop, phone or TV): each part is a solid colour through an anti-aliased
//      signed-distance mask, drawn once and looped;
//   3. the unit is put on a transparent full frame and projected through a perspective camera whose tilt, rotation,
//      scale and offset are keyframed (a still, flat stage skips this);
//   4. a soft two-part shadow (wide ambient + tight contact) is blurred from the projected alpha at reduced size;
//   5. backdrop, shadows and unit are layered into one opaque full frame.
// Everything stays in YUV with alpha (overlay's fast path); measured on 8 cores at 1080p, a staged clip costs about
// 0.07 s per frame on top of the backdrop, against 0.13 s for the same graph in RGBA.
import { expressionFor } from "./Motion.js";
import { stageMoves } from "../engine/StageSchema.js";

const evenUp = v => Math.ceil(v / 2) * 2;
const num = v => Number(Number(v).toFixed(4)).toString();
const hex = c => `0x${c.replace("#", "")}`;
const rgb = c => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));

/** Signed distance (px) to a rounded rectangle, as an ffmpeg expression over pixel centres. */
export function sdRoundRect({ x, y, w, h, r }) {
  const cx = num(x + w / 2), cy = num(y + h / 2), hx = num(w / 2 - r), hy = num(h / 2 - r);
  const qx = `(abs(X+0.5-${cx})-${hx})`, qy = `(abs(Y+0.5-${cy})-${hy})`;
  return `(hypot(max(${qx},0),max(${qy},0))+min(max(${qx},${qy}),0)-${num(r)})`;
}
const coverage = sd => `clip(0.5-${sd},0,1)`;

/**
 * The parts of a device body, back to front. Each part: its box in unit pixels, a coverage expression in the box's
 * own coordinates, a colour (or a vertical gradient {top, bottom}) and an opacity.
 */
export function deviceParts(resolved) {
  const m = resolved.metrics;
  const dark = resolved.deviceColor !== "silver";
  const local = (box, shape) => ({ x: shape.x - box.x, y: shape.y - box.y, w: shape.w, h: shape.h, r: shape.r });
  const part = (box, shapes, color, opacity = 1) => ({
    box: { x: Math.floor(box.x), y: Math.floor(box.y), w: evenUp(box.w + 2), h: evenUp(box.h + 2) },
    alpha: shapes(b => coverage(sdRoundRect(local({ x: Math.floor(box.x), y: Math.floor(box.y) }, b)))), color, opacity,
  });
  if (resolved.device === "laptop") {
    const lid = { x: m.lid.x, y: 0, w: m.lid.w, h: m.lid.h, r: m.lid.r };
    const rimW = Math.max(1.5, 0.0035 * m.lid.w);
    const bezel = { x: lid.x + rimW, y: rimW, w: lid.w - 2 * rimW, h: lid.h - 2 * rimW, r: Math.max(0, lid.r - rimW) };
    const base = { x: 0, y: m.base.y - 1, w: m.base.w, h: m.base.h + 1, r: m.base.h * 0.55 };
    const lip = { x: base.x, y: base.y, w: base.w, h: Math.max(2, base.h * 0.16), r: 0 };
    const notch = { x: m.base.w / 2 - 0.08 * m.base.w, y: base.y - 0.5 * m.base.h, w: 0.16 * m.base.w, h: 0.85 * m.base.h, r: 0.42 * m.base.h };
    const camR = 0.0032 * m.lid.w;
    const cam = { x: lid.x + lid.w / 2 - camR, y: m.screenY / 2 - camR, w: 2 * camR, h: 2 * camR, r: camR };
    const baseColor = dark ? { top: "#8d929b", bottom: "#33363c" } : { top: "#eceef2", bottom: "#9a9ea7" };
    return [
      part(base, f => f(base), baseColor),
      part(lip, f => `${f(lip)}*${f(base)}`, dark ? "#c4c8cf" : "#ffffff", 0.75),
      part(notch, f => `${f(notch)}*${f(base)}`, dark ? "#24262b" : "#7e828b", 0.6),
      part(lid, f => f(lid), dark ? "#474a52" : "#c9ccd3"),
      part(bezel, f => f(bezel), "#07080a"),
      part(cam, f => f(cam), "#1c1f27"),
    ];
  }
  if (resolved.device === "tv") {
    const panel = { x: 0, y: 0, w: m.panel.w, h: m.panel.h, r: m.panel.r };
    const rimW = Math.max(1, 0.0025 * m.panel.w);
    const inner = { x: rimW, y: rimW, w: panel.w - 2 * rimW, h: panel.h - 2 * rimW, r: Math.max(0, panel.r - rimW) };
    const neck = { x: m.neck.x, y: m.neck.y - 1, w: m.neck.w, h: m.neck.h + 2, r: 0 };
    const foot = { x: m.foot.x, y: m.foot.y, w: m.foot.w, h: m.foot.h, r: m.foot.h / 2 };
    const led = { x: panel.w / 2 - 0.004 * panel.w, y: panel.h - m.screenY * 0.55, w: 0.008 * panel.w, h: Math.max(1, m.screenY * 0.25), r: 0 };
    return [
      part(neck, f => f(neck), dark ? { top: "#2a2c31", bottom: "#4a4d55" } : { top: "#a7abb3", bottom: "#d9dce2" }),
      part(foot, f => f(foot), dark ? { top: "#5a5e66", bottom: "#2b2d32" } : { top: "#eceef2", bottom: "#9a9ea7" }),
      part(panel, f => f(panel), dark ? "#3a3c43" : "#c9ccd3"),
      part(inner, f => f(inner), "#06070a"),
      part(led, f => f(led), "#d8463f", 0.85),
    ];
  }
  const body = { x: 0, y: 0, w: resolved.unit.w, h: resolved.unit.h, r: m.outer };
  const inner = { x: m.rim, y: m.rim, w: body.w - 2 * m.rim, h: body.h - 2 * m.rim, r: Math.max(0, m.outer - m.rim) };
  const parts = [
    part(body, f => f(body), dark ? "#43464e" : "#d5d8de"),
    part(inner, f => f(inner), dark ? "#0b0c0f" : "#101114"),
  ];
  return parts;
}

/** Phone camera island over the top of the screen, in unit pixels. */
export function islandPart(resolved) {
  const m = resolved.metrics, s = resolved.screen;
  const short = Math.min(s.w, s.h);
  const w = 0.3 * short, h = 0.085 * short;
  const box = { x: m.screenX + (s.w - w) / 2, y: m.screenY + 0.03 * short, w, h, r: h / 2 };
  const b = { x: Math.floor(box.x), y: Math.floor(box.y), w: evenUp(w + 2), h: evenUp(h + 2) };
  return { box: b, alpha: coverage(sdRoundRect({ ...box, x: box.x - b.x, y: box.y - b.y })), color: "#040406", opacity: 1 };
}

/** One frame only, then looped for the clip: a static image costs one evaluation. */
const once = F => `r=${F}:d=1,trim=end_frame=1`;
const looped = (F, duration) => `loop=loop=-1:size=1,trim=duration=${num(duration)},setpts=N/${F}/TB`;

/** Graph lines that draw `parts` onto a transparent w x h canvas; returns the label of the static (unlooped) image. */
function paintParts(parts, size, prefix, graph, F) {
  graph.push(`color=c=black@0:s=${size.w}x${size.h}:${once(F)},format=yuva420p[${prefix}0]`);
  parts.forEach((p, k) => {
    const fill = typeof p.color === "string"
      ? `color=c=${hex(p.color)}:s=${p.box.w}x${p.box.h}:${once(F)},format=yuv420p`
      : (() => {
        const [t, b] = [rgb(p.color.top), rgb(p.color.bottom)];
        const ch = i => `${num(t[i])}+${num(b[i] - t[i])}*Y/${p.box.h}`;
        return `color=c=black:s=${p.box.w}x${p.box.h}:${once(F)},format=gbrp,geq=r='${ch(0)}':g='${ch(1)}':b='${ch(2)}',format=yuv420p`;
      })();
    const alpha = p.opacity < 1 ? `255*${num(p.opacity)}*${p.alpha}` : `255*${p.alpha}`;
    graph.push(`${fill}[${prefix}c${k}]`);
    graph.push(`color=c=black:s=${p.box.w}x${p.box.h}:${once(F)},format=gray,geq=lum='${alpha}'[${prefix}m${k}]`);
    graph.push(`[${prefix}c${k}][${prefix}m${k}]alphamerge[${prefix}p${k}]`);
    graph.push(`[${prefix}${k}][${prefix}p${k}]overlay=${p.box.x}:${p.box.y}:format=yuv420[${prefix}${k + 1}]`);
  });
  return `${prefix}${parts.length}`;
}

/**
 * Backdrop colour channels on a small canvas (scaled up afterwards, smooth by construction): mesh glows that orbit
 * slowly over a base colour, or a linear gradient that turns slowly; both darken toward the corners (vignette).
 */
export function backdropPaint(backdrop, { w, h, duration }) {
  const [base, ...glows] = backdrop.colors.map(rgb);
  const drift = backdrop.drift ? 1 : 0;
  const v = backdrop.vignette ?? 0;
  const vig = v > 0 ? `*(1-${num(0.55 * v)}*(pow(X/${w}-0.5,2)+pow(Y/${h}-0.5,2))*2)` : "";
  if (backdrop.kind === "gradient") {
    const stops = [base, ...glows];
    const a = (backdrop.angle * Math.PI) / 180;
    const turn = drift ? `+0.3*sin(2*PI*T/${num(Math.max(duration, 1) * 2)})` : "";
    const setup = `st(0,clip((X/${w}-0.5)*cos(${num(a)}${turn})+(Y/${h}-0.5)*sin(${num(a)}${turn})+0.5,0,1))`;
    const n = stops.length - 1;
    const channel = i => {
      let expr = num(stops[n][i]);
      for (let k = n - 1; k >= 0; k--) {
        expr = `if(lt(ld(0),${num((k + 1) / n)}),${num(stops[k][i])}+${num(stops[k + 1][i] - stops[k][i])}*clip(ld(0)*${n}-${k},0,1),${expr})`;
      }
      return `${setup};(${expr})${vig}`;
    };
    return { r: channel(0), g: channel(1), b: channel(2) };
  }
  const ar = num(w / h);
  const spots = [
    { x: 0.16, y: 0.2, s: 0.42, ax: 0.08, ay: 0.06, f: 0.9 },
    { x: 0.88, y: 0.28, s: 0.38, ax: 0.07, ay: 0.08, f: 0.75 },
    { x: 0.7, y: 0.92, s: 0.46, ax: 0.09, ay: 0.05, f: 0.8 },
    { x: 0.08, y: 0.96, s: 0.34, ax: 0.06, ay: 0.07, f: 0.6 },
  ].slice(0, glows.length);
  const period = num(Math.max(duration, 6) * 1.6);
  const setup = spots.map((sp, k) => {
    const cx = drift ? `(${sp.x}+${sp.ax}*sin(2*PI*T/${period}+${num(k * 1.7)}))` : `${sp.x}`;
    const cy = drift ? `(${sp.y}+${sp.ay}*cos(2*PI*T/${period}+${num(k * 2.3)}))` : `${sp.y}`;
    return `st(${k},${sp.f}*exp(-(pow((X/${w}-${cx})*${ar},2)+pow(Y/${h}-${cy},2))/${num(sp.s * sp.s)}))`;
  }).join(";");
  const sum = `(0.55+${spots.map((_, k) => `ld(${k})`).join("+")})`;
  const channel = i => `${setup};((${num(base[i])}*0.55+${spots.map((_, k) => `${num(glows[k][i])}*ld(${k})`).join("+")})/${sum})${vig}`;
  return { r: channel(0), g: channel(1), b: channel(2) };
}

/**
 * Perspective corner expressions: the corners of the full transparent frame (which holds the unit at rest) projected
 * through a camera `D` px away, rotated about the unit's centre. Variables: in (frame number), F (fps).
 */
export function cornerExpressions(resolved, { F }) {
  const { frame: { w: W, h: H }, unit, keys, fallback } = resolved;
  const T = `(in/${F})`;
  const D = num(resolved.perspective);
  const cx = unit.x + unit.w / 2, cy = unit.y + unit.h / 2;
  const v = (get, fb) => expressionFor(keys, get, T, fb);
  const setup = [
    `st(0,(${v(k => k.tiltX, fallback.tiltX)})*PI/180)`,
    `st(1,(${v(k => k.tiltY, fallback.tiltY)})*PI/180)`,
    `st(2,(${v(k => k.rotate, fallback.rotate)})*PI/180)`,
    `st(3,${v(k => k.scale, fallback.scale)})`,
    `st(4,(${v(k => k.x, fallback.x)})*${W})`,
    `st(5,(${v(k => k.y, fallback.y)})*${H})`,
  ].join(";");
  const corner = (px, py) => {
    // in-plane rotation, then about the vertical axis, then about the horizontal axis; z points at the camera
    const X = `(${num(px)})`, Y = `(${num(py)})`;
    const pre = `${setup};st(6,${X}*cos(ld(2))-${Y}*sin(ld(2)));st(7,${X}*sin(ld(2))+${Y}*cos(ld(2)));`
      + `st(8,-ld(6)*sin(ld(1)));st(9,ld(7)*sin(ld(0))+ld(8)*cos(ld(0)))`;
    const persp = `ld(3)*${D}/(${D}-ld(9))`;
    return {
      x: `${pre};${num(cx)}+ld(4)+ld(6)*cos(ld(1))*${persp}`,
      y: `${pre};${num(cy)}+ld(5)+(ld(7)*cos(ld(0))-ld(8)*sin(ld(0)))*${persp}`,
    };
  };
  const c = [corner(-cx, -cy), corner(W - cx, -cy), corner(-cx, H - cy), corner(W - cx, H - cy)];
  return { x0: c[0].x, y0: c[0].y, x1: c[1].x, y1: c[1].y, x2: c[2].x, y2: c[2].y, x3: c[3].x, y3: c[3].y };
}

/** Where a point of the unit (unit pixels) lands on the frame at clip time t: the same projection, in JavaScript. */
export function projectPoint(resolved, px, py, t, sample) {
  const { unit, keys, fallback, frame } = resolved;
  const get = (f, fb) => sample(keys, f, t, fb);
  const rx = get(k => k.tiltX, fallback.tiltX) * Math.PI / 180, ry = get(k => k.tiltY, fallback.tiltY) * Math.PI / 180;
  const rz = get(k => k.rotate, fallback.rotate) * Math.PI / 180, s = get(k => k.scale, fallback.scale);
  const dx = get(k => k.x, fallback.x) * frame.w, dy = get(k => k.y, fallback.y) * frame.h;
  const x = px - unit.w / 2, y = py - unit.h / 2;
  const x6 = x * Math.cos(rz) - y * Math.sin(rz), y7 = x * Math.sin(rz) + y * Math.cos(rz);
  const z8 = -x6 * Math.sin(ry), z9 = y7 * Math.sin(rx) + z8 * Math.cos(rx);
  const p = s * resolved.perspective / (resolved.perspective - z9);
  return { x: unit.x + unit.w / 2 + dx + x6 * Math.cos(ry) * p, y: unit.y + unit.h / 2 + dy + (y7 * Math.cos(rx) - z8 * Math.sin(rx)) * p };
}

const geq = ch => `geq=r='${ch.r}':g='${ch.g}':b='${ch.b}'`;

/** The backdrop as one opaque full frame (yuv420p); returns its label. */
function backdropLines(resolved, i, graph, { F, duration, sourceLabel, imageInput }) {
  const { w: W, h: H } = resolved.frame;
  const b = resolved.backdrop;
  const out = `s${i}bg`;
  const dither = "noise=alls=2:allf=u";
  if (b.kind === "blur" && sourceLabel) {
    const q = { w: Math.max(16, Math.round(W / 8 / 2) * 2), h: Math.max(16, Math.round(H / 8 / 2) * 2) };
    graph.push(`[${sourceLabel}]fps=${F},setpts=PTS-STARTPTS,scale=${q.w}:${q.h}:force_original_aspect_ratio=increase:flags=area,crop=${q.w}:${q.h},gblur=sigma=${num(Math.max(3, q.h / 14))},eq=brightness=-0.14:saturation=1.3,scale=${W}:${H}:flags=bicubic,format=yuv420p,${dither}[${out}]`);
    return out;
  }
  if (b.kind === "image" && imageInput !== null && imageInput !== undefined) {
    const D = num(Math.max(duration, 0.1));
    const zoom = b.drift ? `,scale=w='trunc(${W}*(1+0.05*t/${D})/2)*2':h='trunc(${H}*(1+0.05*t/${D})/2)*2':eval=frame,crop=${W}:${H}` : "";
    graph.push(`[${imageInput}:v]fps=${F},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}${b.blur > 0 ? `,gblur=sigma=${num(b.blur * H / 30)}` : ""}${zoom},format=yuv420p[${out}]`);
    return out;
  }
  if (b.kind === "solid") {
    graph.push(`color=c=${hex(b.colors[0])}:s=${W}x${H}:${once(F)},format=yuv420p,${looped(F, duration)}[${out}]`);
    return out;
  }
  // mesh or gradient: painted at 1/20 size (the colour field is smooth) and scaled up; a still one is painted once
  const small = { w: Math.max(32, Math.round(W / 20)), h: Math.max(18, Math.round(H / 20)) };
  const paint = backdropPaint(b.kind === "gradient" ? b : { ...b, kind: "mesh" }, { ...small, duration });
  if (b.drift) graph.push(`color=c=black:s=${small.w}x${small.h}:r=${F}:d=${num(duration)},format=gbrp,${geq(paint)},scale=${W}:${H}:flags=bicubic,format=yuv420p,${dither}[${out}]`);
  else graph.push(`color=c=black:s=${small.w}x${small.h}:${once(F)},format=gbrp,${geq(paint)},scale=${W}:${H}:flags=bicubic,format=yuv420p,${dither},${looped(F, duration)}[${out}]`);
  return out;
}

/**
 * The full staged frame for one layer. `inner(sourceLabel, innerLayer)` is FfmpegGraph's own layer chain (fit,
 * camera, rounded corners, effects) and returns its chain text. Returns {chain, x, y} like a layer chain.
 */
export function stageChain(source, layer, i, graph, { F, at, inner, imageInput = null }) {
  const st = layer.stage;
  const duration = layer.duration;
  const { w: W, h: H } = st.frame;
  let src = source;
  let backSrc = null;
  if (st.backdrop.kind === "blur") {
    graph.push(`[${source}]split=2[s${i}v][s${i}k]`);
    src = `s${i}v`;
    backSrc = `s${i}k`;
  }
  // 1. the screen: the clip's own chain at screen size with rounded corners
  const innerLayer = {
    ...layer, stage: undefined, fit: "cover", focus: { x: 0.5, y: 0.5 },
    motion: { box: { x: 0, y: 0, w: 1, h: 1 }, content: { w: st.screen.w, h: st.screen.h }, radius: st.screen.radius, shadow: null, opacity: 1,
      keyframes: [], camera: layer.motion?.camera ?? [], maxBox: { w: 1, h: 1 } },
  };
  graph.push(`${inner(src, innerLayer)},format=yuva420p[s${i}scr]`);

  // 2. the device unit: body drawn once, screen on it, island over it
  let unit = `s${i}scr`;
  if (st.device !== "none") {
    const body = paintParts(deviceParts(st), st.unit, `s${i}d`, graph, F);
    graph.push(`[${body}]${looped(F, duration)}[s${i}body]`);
    graph.push(`[s${i}body][s${i}scr]overlay=${Math.round(st.metrics.screenX)}:${Math.round(st.metrics.screenY)}:format=yuv420:eof_action=pass[s${i}dev]`);
    unit = `s${i}dev`;
    if (st.notch) {
      const island = paintParts([islandPart(st)], st.unit, `s${i}n`, graph, F);
      graph.push(`[${island}]${looped(F, duration)}[s${i}isl]`);
      graph.push(`[${unit}][s${i}isl]overlay=0:0:format=yuv420[s${i}devn]`);
      unit = `s${i}devn`;
    }
  }

  // 3. on the full frame, projected
  const projected = stageMoves(st)
    ? `,perspective=${Object.entries(cornerExpressions(st, { F })).map(([k, e]) => `${k}='${e}'`).join(":")}:interpolation=linear:sense=destination:eval=frame`
    : "";
  graph.push(`[${unit}]pad=${W}:${H}:${st.unit.x}:${st.unit.y}:color=black@0${projected},split=3[s${i}w][s${i}wa][s${i}wc]`);

  // 4. shadows: the projected alpha, reduced, blurred, faded, back to full size, as the alpha of black
  const strength = st.shadow;
  const shadow = (label, out, { div, sigma, opacity }) => {
    const sw = Math.max(16, Math.round(W / div / 2) * 2), sh = Math.max(16, Math.round(H / div / 2) * 2);
    graph.push(`[${label}]alphaextract,scale=${sw}:${sh}:flags=area,gblur=sigma=${num(Math.max(0.6, sigma / div))},lut=y=val*${num(opacity)},scale=${W}:${H}:flags=bicubic[${out}m]`);
    graph.push(`color=c=black:s=${W}x${H}:${once(F)},format=yuv420p,${looped(F, duration)}[${out}k]`);
    graph.push(`[${out}k][${out}m]alphamerge[${out}]`);
  };
  shadow(`s${i}wa`, `s${i}sa`, { div: 4, sigma: 0.045 * H, opacity: 0.7 * strength });
  shadow(`s${i}wc`, `s${i}sc`, { div: 2, sigma: 0.008 * H, opacity: 0.55 * strength });

  // 5. backdrop, shadows (offset down: light from above), unit
  const bg = backdropLines(st, i, graph, { F, duration, sourceLabel: backSrc, imageInput });
  graph.push(`[${bg}][s${i}sa]overlay=0:${Math.round(0.04 * H)}:format=yuv420[s${i}b1]`);
  graph.push(`[s${i}b1][s${i}sc]overlay=0:${Math.round(0.007 * H)}:format=yuv420[s${i}b2]`);
  graph.push(`[s${i}b2][s${i}w]overlay=0:0:format=yuv420[s${i}out]`);
  return { chain: `[s${i}out]format=yuva420p,setpts=round(PTS-STARTPTS+${at}/TB)`, x: "0", y: "0" };
}

