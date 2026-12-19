// Speed ramps: play dull stretches of a take (typing, waiting for a build) faster, easing in and out of the
// faster speed instead of jumping to it. Pure maths plus the ffmpeg arguments that write the ramped copy.
//
// A ramp is {from, to, rate, ease}: source seconds [from, to] play at up to `rate` times normal speed; the
// first and last `ease` seconds of it ramp the speed smoothly. We ease the *time density* (output seconds per
// source second) with a raised cosine from 1 down to 1/rate and back, so the time map has a closed form:
//
//   saved(x) = c·(x/2 − r/(2π)·sin(πx/r))            ramping up,   x = T − from in [0, r]
//            = c·(r/2 + x − r)                       at full speed
//            = c·(L − 2r + r/2 + y/2 + r/(2π)·sin(πy/r))  ramping down, y = T − (to − r) in [0, r]
//   with c = 1 − 1/rate, L = to − from;   output(T) = T − Σ saved over the ramps before T
//
// Speed is continuous and its slope is zero where a ramp starts and ends (no visible jolt). Output length of a
// ramp: L − c·(L − r). The same map moves the take's marks, so cuts on marks still land on the same moment.
//
// Audio over a ramp is muted (default), ducked (time-stretched, 16 dB down) or kept (time-stretched), with
// 80 ms fades at the edges; elsewhere it is untouched.

const r4 = v => Math.round(v * 10000) / 10000;
const n = v => Number(v.toFixed(7)).toString();

/** Validated, sorted ramps; throws with every problem. Ease is clamped to half the ramp. */
export function normalizeRamps(ramps, { duration = Infinity } = {}) {
  const problems = [];
  const out = ramps.map((r, i) => {
    const from = Number(r.from), to = Number(r.to), rate = Number(r.rate ?? 4);
    if (!(Number.isFinite(from) && Number.isFinite(to)) || to <= from) problems.push(`ramp ${i + 1}: from ${r.from} to ${r.to} is not a forward range`);
    if (!(rate > 1 && rate <= 20)) problems.push(`ramp ${i + 1}: rate ${r.rate} must be above 1 and at most 20`);
    if (from < 0 || to > duration + 1e-6) problems.push(`ramp ${i + 1}: ${from}–${to} s is outside the take (0–${duration} s)`);
    const ease = Math.max(0, Math.min(Number(r.ease ?? 0.6), (to - from) / 2));
    return { from, to, rate, ease };
  }).sort((a, b) => a.from - b.from);
  out.forEach((r, i) => { if (i && r.from < out[i - 1].to - 1e-6) problems.push(`ramps ${i} and ${i + 1} overlap`); });
  if (problems.length) { const e = new Error(problems.join("; ")); e.problems = problems; throw e; }
  return out;
}

/** Source seconds saved inside one ramp up to source time T. */
function savedIn(r, T) {
  const c = 1 - 1 / r.rate, L = r.to - r.from, k = r.ease;
  if (T <= r.from) return 0;
  const x = Math.min(T, r.to) - r.from;
  if (k <= 0) return c * x;
  if (x <= k) return c * (x / 2 - k / (2 * Math.PI) * Math.sin(Math.PI * x / k));
  if (x <= L - k) return c * (k / 2 + x - k);
  const y = x - (L - k);
  return c * (L - 2 * k + k / 2 + y / 2 + k / (2 * Math.PI) * Math.sin(Math.PI * y / k));
}

/** The time map of a set of normalized ramps. */
export function timeMap(ramps) {
  const map = T => T - ramps.reduce((s, r) => s + savedIn(r, T), 0);
  /** Playback speed at source time T (1 outside ramps). */
  const speed = T => {
    const r = ramps.find(x => T > x.from && T < x.to);
    if (!r) return 1;
    const c = 1 - 1 / r.rate, x = T - r.from, L = r.to - r.from, k = r.ease;
    let saving = c;
    if (k > 0 && x < k) saving = c * (1 - Math.cos(Math.PI * x / k)) / 2;
    else if (k > 0 && x > L - k) saving = c * (1 + Math.cos(Math.PI * (x - (L - k)) / k)) / 2;
    return 1 / (1 - saving);
  };
  /** Source time for an output time (bisection; the map is strictly increasing). */
  const invert = t => {
    let lo = 0, hi = Math.max(t, 1);
    while (map(hi) < t) hi *= 2;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (map(mid) < t) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  };
  return { map, speed, invert, ramps };
}

/** One ramp's term of the setpts expression over the frame time T (seconds). */
function savedExpr(r) {
  const c = n(1 - 1 / r.rate), L = r.to - r.from, k = r.ease;
  const x = `(min(T,${n(r.to)})-${n(r.from)})`;
  if (k <= 0) return `if(gt(T,${n(r.from)}),${c}*${x},0)`;
  const up = `${c}*(${x}/2-${n(k / (2 * Math.PI))}*sin(${n(Math.PI / k)}*${x}))`;
  const flat = `${c}*(${n(k / 2 - k)}+${x})`;
  const y = `(${x}-${n(L - k)})`;
  const down = `${c}*(${n(L - 2 * k + k / 2)}+${y}/2+${n(k / (2 * Math.PI))}*sin(${n(Math.PI / k)}*${y}))`;
  return `if(gt(T,${n(r.from)}),if(lte(${x},${n(k)}),${up},if(lte(${x},${n(L - k)}),${flat},${down})),0)`;
}

/** ffmpeg `setpts` expression (output PTS in time-base units) for the ramps. */
export function setptsExpr(ramps) {
  if (!ramps.length) return "PTS";
  return `(T-${ramps.map(savedExpr).join("-")})/TB`;
}

/** Audio pieces in source time: [{from, to, ramp, tempo}] covering [0, duration]. */
export function audioPieces(ramps, duration, map = timeMap(ramps).map) {
  const pieces = [];
  let t = 0;
  for (const r of ramps) {
    if (r.from > t) pieces.push({ from: t, to: r.from, ramp: false, tempo: 1 });
    pieces.push({ from: r.from, to: r.to, ramp: true, tempo: (r.to - r.from) / (map(r.to) - map(r.from)) });
    t = r.to;
  }
  if (duration > t) pieces.push({ from: t, to: duration, ramp: false, tempo: 1 });
  return pieces;
}

/** atempo accepts 0.5..100 per instance; chain for exact larger factors keeps each step mild. */
function atempoChain(tempo) {
  const out = [];
  let left = tempo;
  while (left > 2) { out.push("atempo=2"); left /= 2; }
  out.push(`atempo=${n(left)}`);
  return out;
}

/**
 * ffmpeg arguments that write the ramped copy of a take: H.264 (high quality, it is an intermediate) and AAC.
 * `audio` is "mute" | "duck" | "keep"; `hasAudio` false writes a silent track so the asset stays uniform.
 */
export function rampArgs({ input, output, ramps, duration, fps, audio = "mute", hasAudio = true, crf = 16, preset = "fast" }) {
  const tm = timeMap(ramps);
  const outDuration = tm.map(duration);
  const graph = [`[0:v]setpts='${setptsExpr(ramps)}',fps=${fps},format=yuv420p[v]`];
  if (hasAudio) {
    const pieces = audioPieces(ramps, duration, tm.map);
    const labels = pieces.map((p, i) => {
      const f = [`atrim=${n(p.from)}:${n(p.to)}`, "asetpts=PTS-STARTPTS"];
      if (p.ramp) {
        const len = tm.map(p.to) - tm.map(p.from);
        if (audio === "mute") f.push("volume=0");
        else {
          f.push(...atempoChain(p.tempo));
          if (audio === "duck") f.push("volume=-16dB");
          f.push(`afade=t=in:d=0.08`, `afade=t=out:st=${n(Math.max(0, len - 0.08))}:d=0.08`);
        }
        f.push(`apad=whole_dur=${n(len)}`, `atrim=0:${n(len)}`);
      }
      graph.push(`[a${i}]${f.join(",")}[p${i}]`);
      return `[p${i}]`;
    });
    graph.splice(1, 0, `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=${pieces.length}${pieces.map((_, i) => `[a${i}]`).join("")}`);
    graph.push(`${labels.join("")}concat=n=${pieces.length}:v=0:a=1,apad=whole_dur=${n(outDuration)},atrim=0:${n(outDuration)}[a]`);
  } else {
    graph.push(`anullsrc=r=48000:cl=stereo,atrim=0:${n(outDuration)}[a]`);
  }
  return [
    "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
    "-i", input, "-filter_complex", graph.join(";\n"), "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", preset, "-crf", String(crf), "-pix_fmt", "yuv420p", "-r", String(fps),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-t", n(outDuration), "-movflags", "+faststart", output,
  ];
}

/** The take index of a ramped copy: marks moved by the time map, plus a pair of `ramp` marks per ramp. */
export function remapTake(take, ramps) {
  const { map } = timeMap(ramps);
  const moveData = d => (d && typeof d === "object" ? {
    ...d, ...(Number.isFinite(d.heardAt) ? { heardAt: r4(map(d.heardAt)) } : {}), ...(Number.isFinite(d.heardUntil) ? { heardUntil: r4(map(d.heardUntil)) } : {}),
    // take seconds a reply mark carries (its start, a recorded reply's span) move with the picture too
    ...(Number.isFinite(d.at) ? { at: r4(map(d.at)) } : {}), ...(Number.isFinite(d.from) ? { from: r4(map(d.from)) } : {}), ...(Number.isFinite(d.to) ? { to: r4(map(d.to)) } : {}),
  } : d);
  const marks = (take?.markList ?? []).map(m => ({ ...m, v: r4(map(m.v)), ...(m.data !== undefined ? { data: moveData(m.data) } : {}) }));
  ramps.forEach((r, i) => {
    marks.push({ kind: "ramp", label: `ramp-${i + 1}-start`, v: r4(map(r.from)), data: { rate: r.rate } });
    marks.push({ kind: "ramp", label: `ramp-${i + 1}-end`, v: r4(map(r.to)), data: { rate: r.rate } });
  });
  marks.sort((a, b) => a.v - b.v);
  return { ...(take ?? {}), markList: marks, ramped: true };
}

/** Ramps in output time, for the timeline and speed badges: [{start, end, rate}]. */
export function outputRanges(ramps) {
  const { map } = timeMap(ramps);
  return ramps.map(r => ({ start: r4(map(r.from)), end: r4(map(r.to)), rate: r.rate, sourceFrom: r.from, sourceTo: r.to }));
}
