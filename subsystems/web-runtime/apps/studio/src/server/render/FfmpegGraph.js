// Render plan -> ffmpeg arguments (spec §8.1 media + overlay + encode
// passes). Pure: callers resolve paths, so the exact command is unit-tested.
//
// Video: a black base canvas of the format's size; every media layer is
// fitted (or effect-scaled), effect-filtered, time-shifted to its clip
// position and overlaid in plan order; pre-rendered transparent overlays
// (titles, captions…) are overlaid the same way.
// Audio: every clip (and the audio of video layers) is normalized to 48 kHz
// stereo, trimmed/looped, effect-filtered, delayed to its position; tracks
// with the `duck` processor are sidechain-compressed under the speech mix;
// voices carry their dialogue level (DialogueLevel.js: one static gain per voice part, measured before the mix);
// everything is mixed, trimmed to the timeline and loudness-normalized.

import { animates, expressionFor, frameSamples } from "./Motion.js";
import { cameraFilters, shutterCameraFilters, motionSpans } from "./MotionBlur.js";
import { stageChain } from "./Stage.js";
import { levelFilters } from "./DialogueLevel.js";
import { joinBalanced } from "./ExpressionTree.js";

const num = v => Number(v.toFixed(3)).toString();

/** Builds one layer's filter chain; multi-input steps flush to labelled graph lines. */
function chainBuilder(start, i, graph) {
  let head = `[${start}]`;
  let parts = [];
  let k = 0;
  const flush = () => {
    const label = `c${i}_${k++}`;
    graph.push(`${head}${(parts.length ? parts : ["null"]).join(",")}[${label}]`);
    return label;
  };
  return {
    add(...filters) { parts.push(...filters); },
    label() { const l = flush(); head = `[${l}]`; parts = []; return l; },
    restart(newHead, filter) { head = newHead; parts = [filter]; },
    merge(other, filter) { const l = flush(); head = `[${l}][${other}]`; parts = [filter]; },
    text() { return `${head}${(parts.length ? parts : ["null"]).join(",")}`; },
  };
}

/**
 * Fit the source into a cw×ch content area (spec: clip `fit`):
 * - contain: scale inside, letterbox with black;
 * - cover: scale to fill and crop around `focus`;
 * - blur: the media fitted inside, over a blurred, darkened cover-fill of itself.
 * Effects that scale on their own (ken-burns) bypass fitting.
 */
function addFit(b, layer, i, graph, { cw, ch, F }) {
  b.add(`fps=${F}`);
  if (layer.motion) b.add("setpts=PTS-STARTPTS"); // keyframe and camera times are clip-relative
  if (layer.handlesScale) return;
  const fx = num(layer.focus?.x ?? 0.5), fy = num(layer.focus?.y ?? 0.5);
  const cover = [`scale=${cw}:${ch}:force_original_aspect_ratio=increase`, `crop=${cw}:${ch}:(iw-${cw})*${fx}:(ih-${ch})*${fy}`];
  if (layer.fit === "cover") { b.add(...cover); return; }
  if (layer.fit === "blur") {
    b.add("split=2");
    const src = b.label(); // split outputs are taken from this label below
    graph[graph.length - 1] = graph[graph.length - 1].replace(/\[[^\]]+\]$/, `[fb${i}][ff${i}]`);
    graph.push(`[fb${i}]${[...cover, "gblur=sigma=40", "eq=brightness=-0.12:saturation=0.8"].join(",")}[fbb${i}]`);
    graph.push(`[ff${i}]scale=${cw}:${ch}:force_original_aspect_ratio=decrease[ffs${i}]`);
    b.restart(`[fbb${i}][ffs${i}]`, "overlay=(W-w)/2:(H-h)/2");
    void src;
    return;
  }
  b.add(`scale=${cw}:${ch}:force_original_aspect_ratio=decrease`, `pad=${cw}:${ch}:(ow-iw)/2:(oh-ih)/2:color=black`);
}

/**
 * Camera filters; with the clip's motion-blur effect, a moving camera is rendered through a shutter (MotionBlur.js).
 * With `spans` (the default) only the frames whose shutter sees the camera move go through it: the clip is split
 * into still and moving spans, each through its own camera chain, and joined again in order. Same frames, bit for bit.
 */
function cameraStage(b, i, graph, camera, blur, { cw, ch, F, duration, spans = true }) {
  const moving = animates(camera, k => k.zoom) || animates(camera, k => k.x) || animates(camera, k => k.y);
  const shutter = () => shutterCameraFilters(camera, { cw, ch, fps: F, samples: blur.samples, shutter: blur.shutter });
  if (!(blur && moving)) { b.add(...cameraFilters(camera, { cw, ch })); return; }
  const cut = spans ? motionSpans(camera, { fps: F, frames: Math.max(1, Math.round(duration * F)), samples: blur.samples, shutter: blur.shutter }) : null;
  if (!cut || (cut.length === 1 && cut[0].moving)) { b.add(...shutter()); return; }
  if (cut.length === 1) { b.add(...cameraFilters(camera, { cw, ch })); return; }
  b.add(`split=${cut.length}`);
  b.label();
  graph[graph.length - 1] = graph[graph.length - 1].replace(/\[[^\]]+\]$/, cut.map((_, j) => `[cs${i}_${j}]`).join(""));
  cut.forEach((sp, j) => {
    const last = j === cut.length - 1;
    // a moving span reads one frame more, so its last frame's shutter group is whole, and drops it after the mix
    const end = last ? "" : `:end_frame=${sp.moving ? sp.to + 1 : sp.to}`;
    const chain = [`trim=start_frame=${sp.from}${end}`, ...(sp.moving ? shutter() : cameraFilters(camera, { cw, ch })),
      ...(sp.moving && !last ? [`trim=end_frame=${sp.to - sp.from}`] : []), "setpts=PTS-STARTPTS"];
    graph.push(`[cs${i}_${j}]${chain.join(",")}[ct${i}_${j}]`);
  });
  b.restart(cut.map((_, j) => `[ct${i}_${j}]`).join(""), `concat=n=${cut.length}:v=1:a=0`);
}

/**
 * A redaction (engine plugin "redact"): the region, padded by a feather, is pixelated and blurred and laid back over
 * itself with soft edges, only for its time range. A frosted box reads as deliberate; delogo's interpolation from the
 * edges drew streaks through text and window borders. Even sizes and offsets keep 4:2:0 chroma aligned.
 */
export function redactRegion(b, r, tag, graph) {
  const even = v => Math.max(0, Math.round(v / 2) * 2);
  const feather = Math.max(4, even(Math.min(r.w, r.h) * 0.35));
  const fw = r.frameW ?? Infinity, fh = r.frameH ?? Infinity;
  const x = even(Math.max(0, r.x - feather)), y = even(Math.max(0, r.y - feather));
  const w = Math.max(8, even(Math.min(fw - x, r.w + 2 * feather))), h = Math.max(8, even(Math.min(fh - y, r.h + 2 * feather)));
  const sigma = Math.max(6, Math.round(Math.min(r.h, 120) * 0.45));
  const enable = r.from !== undefined ? `:enable='between(t,${num(r.from)},${num(r.to)})'` : "";
  b.add("split=2");
  b.label();
  graph[graph.length - 1] = graph[graph.length - 1].replace(/\[[^\]]+\]$/, `[rda${tag}][rdb${tag}]`);
  // alpha: 0 at the outer edge, 1 once `feather` px inside, so the box fades into the picture around it
  const alpha = `255*clip(min(min(X,W-1-X),min(Y,H-1-Y))/${feather},0,1)`;
  graph.push(`[rdb${tag}]crop=${w}:${h}:${x}:${y},scale=${Math.max(2, even(w / 8))}:${Math.max(2, even(h / 8))},scale=${w}:${h}:flags=bilinear,gblur=sigma=${sigma},format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${alpha}'[rdc${tag}]`);
  b.restart(`[rda${tag}][rdc${tag}]`, `overlay=${x}:${y}:format=auto${enable}`);
}

/**
 * One media layer: fit, camera, effects, rounded corners, shadow, opacity and
 * keyframed box, shifted to its clip time. Returns the chain text (the caller
 * appends the output label) and the overlay position expressions.
 */
function layerChain(source, layer, i, graph, { W, H, F, at, blurSpans = true }) {
  const m = layer.motion;
  const b = chainBuilder(source, i, graph);
  const cw = m?.content.w ?? W, ch = m?.content.h ?? H;
  addFit(b, layer, i, graph, { cw, ch, F });
  // on the recording, before the camera moves it
  for (const [k, f] of (layer.preFilters ?? []).entries()) if (typeof f === "string") b.add(f); else if (f?.redact) redactRegion(b, f.redact, `${i}_${k}`, graph);

  if (!m) {
    b.add("format=yuva420p", ...layer.filters, `setpts=round(PTS-STARTPTS+${at}/TB)`);
    return { chain: b.text(), x: "0", y: "0" };
  }

  // Virtual camera: zoom toward (x, y) inside the content, sub-frame smooth (with a shutter: see cameraStage).
  if (m.camera.length && (animates(m.camera, k => k.zoom) || m.camera.some(k => k.zoom !== 1))) cameraStage(b, i, graph, m.camera, layer.motionBlur, { cw, ch, F, duration: layer.duration, spans: blurSpans });
  b.add("format=yuva420p");

  // Rounded corners: an anti-aliased mask computed once and looped.
  if (m.radius > 0) {
    const r = m.radius;
    const dx = `max(max(${r}-X,X-(${cw - 1}-${r})),0)`, dy = `max(max(${r}-Y,Y-(${ch - 1}-${r})),0)`;
    graph.push(`color=c=black:s=${cw}x${ch}:r=${F}:d=${num(1.5 / F)},format=gray,geq=lum='255*clip(${r}+0.5-hypot(${dx},${dy}),0,1)',loop=loop=-1:size=1,trim=duration=${num(layer.duration)},setpts=N/${F}/TB[mk${i}]`);
    b.merge(`mk${i}`, "alphamerge");
  }
  b.add(...layer.filters);

  // Drop shadow: the margin is large enough for the blur, so nothing is cut off.
  let pad = 0;
  if (m.shadow) {
    pad = Math.ceil(3 * m.shadow.sigma) + Math.abs(m.shadow.dy) + 2;
    b.add(`pad=${cw + 2 * pad}:${ch + 2 * pad}:${pad}:${pad}:color=black@0`, "split=2");
    b.label();
    graph[graph.length - 1] = graph[graph.length - 1].replace(/\[[^\]]+\]$/, `[sa${i}][sb${i}]`);
    const d = Math.abs(m.shadow.dy);
    const shift = m.shadow.dy > 0 ? [`pad=iw:ih+${d}:0:${d}:color=black@0`, `crop=iw:ih-${d}:0:0`]
      : m.shadow.dy < 0 ? [`pad=iw:ih+${d}:0:0:color=black@0`, `crop=iw:ih-${d}:0:${d}`] : [];
    graph.push(`[sb${i}]${["colorchannelmixer=rr=0:gg=0:bb=0:aa=" + num(m.shadow.opacity), `gblur=sigma=${num(m.shadow.sigma)}`, ...shift].join(",")}[sc${i}]`);
    b.restart(`[sc${i}][sa${i}]`, "overlay=0:0:format=auto");
    b.add("format=yuva420p");
  }

  // Opacity: constant, or per-frame values sent as commands where they change.
  const opacityKeys = m.keyframes.filter(k => k.opacity !== undefined);
  if (animates(opacityKeys, k => k.opacity)) {
    const samples = frameSamples(opacityKeys, k => k.opacity, { duration: layer.duration, fps: F, fallback: m.opacity });
    // each value is sent half a frame before its frame: sent at the frame's own (rounded) time, a frame at
    // 0.0666667 s came before its command at 0.0667 and kept the old value, so a fade held every third frame
    const cmds = samples.slice(1).map(sm => `${num(Math.max(0, sm.t - 0.5 / F))} colorchannelmixer@op${i} aa ${sm.v}`).join(";");
    b.add(`sendcmd=c='${cmds}'`, `colorchannelmixer@op${i}=aa=${samples[0].v}`, "format=yuva420p");
  } else {
    const o = opacityKeys.length ? opacityKeys[0].opacity : m.opacity;
    if (o < 1) b.add(`colorchannelmixer=aa=${num(o)}`, "format=yuva420p");
  }

  // Keyframed box: scale per frame from the largest box size (never upscales).
  const boxKeys = m.keyframes.filter(k => k.box);
  const fw = cw + 2 * pad, fh = ch + 2 * pad;
  let x, y;
  if (boxKeys.length && (animates(boxKeys, k => k.box.w) || animates(boxKeys, k => k.box.h))) {
    const bw = `(${expressionFor(boxKeys, k => k.box.w, "t", m.box.w)})`, bh = `(${expressionFor(boxKeys, k => k.box.h, "t", m.box.h)})`;
    b.add(`scale=w='max(2,trunc(${fw}*${bw}/${num(m.maxBox.w)}/2)*2)':h='max(2,trunc(${fh}*${bh}/${num(m.maxBox.h)}/2)*2)':eval=frame`);
    const T = `(t-${at})`;
    const sw = `(${expressionFor(boxKeys, k => k.box.w, T, m.box.w)})/${num(m.maxBox.w)}`;
    const sh = `(${expressionFor(boxKeys, k => k.box.h, T, m.box.h)})/${num(m.maxBox.h)}`;
    x = `(${expressionFor(boxKeys, k => k.box.x, T, m.box.x)})*${W}-${pad}*${sw}`;
    y = `(${expressionFor(boxKeys, k => k.box.y, T, m.box.y)})*${H}-${pad}*${sh}`;
  } else {
    const bx = boxKeys.length ? boxKeys[0].box : m.box;
    if (boxKeys.length && (animates(boxKeys, k => k.box.x) || animates(boxKeys, k => k.box.y))) {
      const T = `(t-${at})`;
      x = `(${expressionFor(boxKeys, k => k.box.x, T, bx.x)})*${W}-${pad}`;
      y = `(${expressionFor(boxKeys, k => k.box.y, T, bx.y)})*${H}-${pad}`;
    } else {
      x = String(Math.round(bx.x * W) - pad);
      y = String(Math.round(bx.y * H) - pad);
    }
  }
  b.add(`setpts=round(PTS-STARTPTS+${at}/TB)`);
  return { chain: b.text(), x, y };
}

/** A media layer's chain: a staged clip (backdrop, device, tilt: Stage.js) wraps the plain layer chain. */
function mediaChain(source, layer, i, graph, ctx, { decoded, mediaPath }) {
  if (!layer.stage) return layerChain(source, layer, i, graph, ctx);
  const b = layer.stage.backdrop;
  const imageInput = b.kind === "image" && b.media
    ? decoded(["-loop", "1", "-framerate", String(ctx.F), "-t", num(layer.duration), "-i", mediaPath(b.media)]) : null;
  return stageChain(source, layer, i, graph, { F: ctx.F, at: ctx.at, imageInput, inner: (s, l) => layerChain(s, l, i, graph, { ...ctx, at: "0" }).chain });
}

/** A corner label burned into draft renders, so a draft is never mistaken for the final video. */
export function watermarkFilter(text) {
  const safe = String(text).replace(/[^A-Za-z0-9 ._-]/g, "");
  return `drawtext=text='${safe}':fontsize=h/16:fontcolor=white@0.85:box=1:boxcolor=black@0.45:boxborderw=h/90:x=w-text_w-h/30:y=h/30`;
}

/**
 * `window` ({start, end} seconds) builds the video of that stretch only, from the layers that overlap it; a layer that
 * began earlier gets a negative offset, so its clip-relative effects and camera are unchanged. `streams` is "av"
 * (default), "v" (video only) or "a" (the whole audio mix only). Memory grows with the number of inputs, so long
 * timelines are encoded as video windows plus one audio pass and joined (see OfflineRenderer).
 */
export function buildFfmpegArgs(plan, { mediaPath, overlayPath, overlayBox = null, blurSpans = true, encoder = null, out, exporter = {}, threads, inputThreads = 2, window = null, streams = "av", watermark = null, premaster = false } = {}) {
  const { width: W, height: H } = plan.format;
  const F = plan.fps;
  const wantVideo = streams.includes("v");
  const wantAudio = streams.includes("a");
  if (window && wantAudio) throw new Error("a window renders video only: the audio mix is loudness-normalized as a whole");
  const start = window ? window.start : 0;
  const D = window ? window.end - window.start : plan.duration;
  const crf = exporter.crf ?? 18;
  const preset = exporter.preset ?? "medium";
  // Screen recordings are flat UI with sharp text: "animation" spends bits on edges instead of film grain. "none" turns it off.
  const tune = exporter.tune ?? "animation";
  const profile = exporter.profile ?? "high";
  const audioKbps = exporter.audioKbps ?? 192;
  const lufs = exporter.loudnessLufs ?? -14;
  const tp = exporter.truePeakDb ?? -1;

  const inputs = [];
  const addInput = args => { inputs.push(args); return inputs.length - 1; };
  // Each decoder otherwise keeps about one frame buffer per CPU core; with dozens of 1080p inputs that alone is gigabytes.
  const decoded = args => addInput(["-threads", String(inputThreads), ...args]);
  const graph = [];

  let base = "base0";
  if (wantVideo) {
    addInput(["-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=${F}:d=${num(D)}`]);
    graph.push(`[0:v]format=yuv420p[base0]`);
  }
  const audioStreams = []; // {label, role, duck}

  // A window numbers only the layers it shows, so its graph (and the scene cache key made from it) does not change
  // when clips are added or removed elsewhere on the timeline.
  const shown = window ? plan.layers.filter(layer => layer.at < window.end && layer.at + layer.duration > window.start) : plan.layers;
  shown.forEach((layer, i) => {
    if (!wantVideo) {
      if (layer.type === "overlay" || layer.mediaKind === "image" || !(layer.hasAudio && layer.volume > 0)) return;
      const input = decoded(["-ss", num(layer.in), "-t", num(layer.duration), "-i", mediaPath(layer.media)]);
      graph.push(`[${input}:a]${["aformat=sample_rates=48000:channel_layouts=stereo", "asetpts=PTS-STARTPTS", ...levelFilters(layer.level), ...(layer.soundFilters ?? []), `volume=${num(layer.volume)}`, `adelay=${Math.round(layer.at * 1000)}:all=1`].join(",")}[la${i}]`);
      audioStreams.push({ label: `la${i}`, role: "visual", duck: null });
      return;
    }
    const at = num(layer.at - start);
    const end = num(layer.at - start + layer.duration);
    let placed;
    let input;
    if (layer.type === "overlay") {
      input = decoded(["-i", overlayPath(layer)]);
      // a cropped overlay (OverlayPass.js) sits at its box's offset; its frames carry their own frame times (held
      // frames are not in the file), and the compositor shows the latest one at or before each output frame
      const box = overlayBox?.(layer);
      placed = { chain: `[${input}:v]format=yuva420p,setpts=round(PTS-STARTPTS+${at}/TB)`, x: box ? String(box.x) : "0", y: box ? String(box.y) : "0" };
    } else if (layer.mediaKind === "image") {
      input = decoded(["-loop", "1", "-framerate", String(F), "-t", num(layer.duration), "-i", mediaPath(layer.media)]);
      placed = mediaChain(`${input}:v`, layer, i, graph, { W, H, F, at, blurSpans }, { decoded, mediaPath });
    } else {
      input = decoded(["-ss", num(layer.in), "-t", num(layer.duration), "-i", mediaPath(layer.media)]);
      placed = mediaChain(`${input}:v`, layer, i, graph, { W, H, F, at, blurSpans }, { decoded, mediaPath });
      if (wantAudio && layer.hasAudio && layer.volume > 0) {
        const label = `la${i}`;
        graph.push(`[${input}:a]${["aformat=sample_rates=48000:channel_layouts=stereo", "asetpts=PTS-STARTPTS", ...levelFilters(layer.level), ...(layer.soundFilters ?? []), `volume=${num(layer.volume)}`, `adelay=${Math.round(layer.at * 1000)}:all=1`].join(",")}[${label}]`);
        audioStreams.push({ label, role: "visual", duck: null });
      }
    }
    graph.push(`${placed.chain}[l${i}]`);
    const next = `base${i + 1}`;
    const pos = placed.x === "0" && placed.y === "0" ? "" : `x='${placed.x}':y='${placed.y}':`;
    // a track region turned this layer off over parts of it (engine/Regions.js): those spans are left out
    const gaps = joinBalanced((layer.off ?? []).map(([s, e]) => `(1-gte(t,${num(s - start)})*lt(t,${num(e - start)}))`), "*");
    graph.push(`[${base}][l${i}]overlay=${pos}eof_action=pass:enable='between(t,${at},${end})${gaps ? `*${gaps}` : ""}'[${next}]`);
    base = next;
  });
  // a hardware encoder (EncoderProbe.encoderArgs): its device before the inputs, the frames uploaded at the end
  const hw = wantVideo && encoder ? encoder : null;
  if (wantVideo) graph.push(`[${base}]${watermark ? `${watermarkFilter(watermark)},` : ""}format=yuv420p${hw ? `,${hw.upload.join(",")}` : ""}[vout]`);
  const codec = hw ? hw.codec : ["-c:v", "libx264", "-preset", preset, "-crf", String(crf), ...(tune === "none" ? [] : ["-tune", tune]), "-profile:v", profile, "-pix_fmt", "yuv420p"];
  const video = ["-map", "[vout]", ...codec, "-r", String(F), ...(threads ? ["-threads", String(threads)] : [])];
  if (!wantAudio) {
    return [
      "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
      ...(hw ? hw.global : []), ...inputs.flat(), "-filter_complex", graph.join(";\n"), ...video, "-an",
      "-frames:v", String(Math.round(D * F)), out,
    ];
  }

  plan.audio.forEach((clip, j) => {
    const input = clip.loop
      ? addInput(["-stream_loop", "-1", "-ss", num(clip.in), "-i", mediaPath(clip.media)])
      // No "-ss 0" for a FLAC: it changes nothing there, but ffmpeg 6.1 then loses one of a single frame, as our click
      // sounds are. AAC keeps it: it decides where the encoder's lead-in ends.
      : addInput([...(clip.in > 0 || !/\.flac$/iu.test(clip.media) ? ["-ss", num(clip.in)] : []), "-t", num(clip.duration), "-i", mediaPath(clip.media)]);
    const label = `a${j}`;
    // the dialogue level (DialogueLevel.js) after the clip's own effects, before the sound design's and regions' gain
    const filters = clip.level?.length ? [...clip.filters.slice(0, clip.levelAt ?? clip.filters.length), ...levelFilters(clip.level), ...clip.filters.slice(clip.levelAt ?? clip.filters.length)] : clip.filters;
    const parts = [`[${input}:a]aformat=sample_rates=48000:channel_layouts=stereo`, `atrim=0:${num(clip.duration)}`, "asetpts=PTS-STARTPTS", ...filters];
    if (clip.volume !== 1) parts.push(`volume=${num(clip.volume)}`);
    parts.push(`adelay=${Math.round(clip.at * 1000)}:all=1`);
    graph.push(`${parts.join(",")}[${label}]`);
    audioStreams.push({ label, role: clip.role, duck: clip.duck });
  });

  // Ducking: one speech mix per distinct `under` set, fed as a sidechain.
  const groups = new Map();
  for (const s of audioStreams) {
    if (!s.duck) continue;
    const key = [...new Set(s.duck.under)].sort().join("+");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const uses = new Map(audioStreams.map(s => [s.label, 1]));
  const groupSpeech = new Map();
  for (const [key, members] of groups) {
    const roles = new Set(key.split("+"));
    const speech = audioStreams.filter(s => roles.has(s.role) && !members.includes(s));
    groupSpeech.set(key, speech);
    for (const s of speech) uses.set(s.label, uses.get(s.label) + 1);
  }
  const taps = new Map(); // label -> remaining split outputs
  for (const s of audioStreams) {
    const n = uses.get(s.label);
    if (n > 1) {
      const outs = Array.from({ length: n }, (_, k) => `${s.label}s${k}`);
      graph.push(`[${s.label}]asplit=${n}${outs.map(o => `[${o}]`).join("")}`);
      taps.set(s.label, outs);
    } else taps.set(s.label, [s.label]);
  }
  const take = label => taps.get(label).shift();
  const mixInputs = [];
  let g = 0;
  for (const [key, members] of groups) {
    const speech = groupSpeech.get(key);
    let sc = null;
    if (speech.length === 1) sc = take(speech[0].label);
    else if (speech.length > 1) {
      sc = `sc${g}`;
      graph.push(`${speech.map(s => `[${take(s.label)}]`).join("")}amix=inputs=${speech.length}:normalize=0:duration=longest[${sc}]`);
    }
    if (sc) {
      // sidechaincompress ends when its sidechain does: pad the speech with silence so a bed that outlasts the
      // last line (music under an end card) keeps playing
      graph.push(`[${sc}]apad=whole_dur=${num(D)}[sp${g}]`);
      sc = `sp${g}`;
    }
    members.forEach((m, k) => {
      const own = take(m.label);
      if (!sc) { mixInputs.push(own); return; }
      let side = sc;
      if (members.length > 1) {
        if (k === 0) graph.push(`[${sc}]asplit=${members.length}${members.map((_, x) => `[${sc}m${x}]`).join("")}`);
        side = `${sc}m${k}`;
      }
      const d = m.duck;
      graph.push(`[${own}][${side}]sidechaincompress=threshold=${d.threshold}:ratio=${d.ratio}:attack=${d.attack}:release=${d.release}[${m.label}d]`);
      mixInputs.push(`${m.label}d`);
    });
    g++;
  }
  for (const s of audioStreams) if (!s.duck) mixInputs.push(take(s.label));

  // The full-length silence goes FIRST: amix takes its timeline from its first input, so a first clip placed later
  // (a take starting at 3.6 s) started the whole mix there and, once joined to the picture, every sound came that
  // much early (audio before the lips).
  const silence = addInput(["-f", "lavfi", "-t", num(D), "-i", "anullsrc=r=48000:cl=stereo"]);
  mixInputs.unshift(`${silence}:a`);
  graph.push(`${mixInputs.map(l => `[${l}]`).join("")}amix=inputs=${mixInputs.length}:normalize=0:duration=longest,atrim=0:${num(D)},${masterStage({ premaster: premaster && !wantVideo, lufs, tp, off: exporter.master === "off" })}[aout]`);

  return [
    "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
    ...inputs.flat(),
    "-filter_complex", graph.join(";\n"),
    ...(wantVideo ? video : ["-vn"]), "-map", "[aout]",
    ...audioCodec({ premaster: premaster && !wantVideo, audioKbps }),
    ...(wantVideo ? ["-movflags", "+faststart"] : []), "-t", num(D), out,
  ];
}

/**
 * The end of the mix. `premaster` (audio only) leaves it unmastered for AudioDesign.masterMix, which measures it
 * and masters it in a second pass; otherwise single-pass loudnorm.
 */
function masterStage({ premaster, lufs, tp, off = false }) {
  return premaster || off ? "aresample=48000" : `loudnorm=I=${lufs}:TP=${tp}:LRA=11,aresample=48000`;
}

/** An unmastered mix is written as 32-bit float WAV, so nothing in it can clip before it is measured. */
function audioCodec({ premaster, audioKbps }) {
  return premaster ? ["-c:a", "pcm_f32le", "-ar", "48000", "-rf64", "auto"] : ["-c:a", "aac", "-b:a", `${audioKbps}k`, "-ar", "48000"];
}
