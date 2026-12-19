// shell/avatar/animation/AvatarVisemeTrack.js
//
// Lip sync from the actual line: the synthesized speech is analysed before it is
// played, into one mouth pose per 1/60 s (VRM visemes aa, ih, ou, ee, oh).
//   - openness follows the loudness of the voice (normalized to the line, so a
//     quiet voice still opens the mouth; pauses close it);
//   - the shape follows where the voice's energy sits in the spectrum: low
//     (rounded vowels) -> oh/ou, middle (open vowels) -> aa, high (front vowels,
//     sibilants) -> ee/ih.
// AvatarLipSyncController plays the track against the clock from the moment the
// voice is heard, so the mouth moves with the words instead of a generic rhythm.

export const VISEME_FPS = 60;

/** In-place radix-2 FFT magnitude spectrum of `frame` (length a power of two). */
function magnitudes(frame) {
  const n = frame.length;
  const re = Float64Array.from(frame);
  const im = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        const ar = re[i + k + len / 2], ai = im[i + k + len / 2];
        const tr = ar * wr - ai * wi, ti = ar * wi + ai * wr;
        re[i + k + len / 2] = re[i + k] - tr; im[i + k + len / 2] = im[i + k] - ti;
        re[i + k] += tr; im[i + k] += ti;
      }
    }
  }
  const out = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) out[k] = Math.hypot(re[k], im[k]);
  return out;
}

// Triangular membership of `x` in [a, peak, b].
const tri = (x, a, peak, b) => (x <= a || x >= b ? 0 : x < peak ? (x - a) / (peak - a) : (b - x) / (b - peak));

/**
 * Pure analysis (testable without audio APIs).
 * @param {Float32Array} samples mono samples in [-1, 1]
 * @param {number} sampleRate
 * @returns {{fps: number, duration: number, frames: Array<{aa:number, ih:number, ou:number, ee:number, oh:number}>}}
 */
export function analyzeVisemes(samples, sampleRate, { fps = VISEME_FPS } = {}) {
  const hop = sampleRate / fps;
  const size = 1 << Math.ceil(Math.log2(Math.max(64, hop * 2)));
  const count = Math.max(0, Math.floor(samples.length / hop));
  const rms = new Float64Array(count), centroid = new Float64Array(count);
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1)));
  const binHz = sampleRate / size;
  for (let f = 0; f < count; f++) {
    const start = Math.round(f * hop + hop / 2 - size / 2);
    const frame = new Float64Array(size);
    let sum = 0;
    for (let i = 0; i < size; i++) {
      const s = samples[start + i] ?? 0;
      frame[i] = s * window[i];
      sum += s * s;
    }
    rms[f] = Math.sqrt(sum / size);
    const mag = magnitudes(frame);
    let num = 0, den = 0;
    for (let k = Math.ceil(150 / binHz); k < mag.length && k * binHz < 5000; k++) { num += k * binHz * mag[k]; den += mag[k]; }
    centroid[f] = den > 0 ? num / den : 0;
  }
  // Loudness relative to the line: its 95th percentile is "fully open".
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.95)] || 1e-6;
  const floor = Math.max(loud * 0.08, 1e-4); // below this the voice is a pause: the mouth closes
  const frames = [];
  for (let f = 0; f < count; f++) {
    const level = rms[f] <= floor ? 0 : Math.min(1, Math.pow((rms[f] - floor) / (loud - floor), 0.65));
    const c = centroid[f];
    // Shape weights from the spectral centroid (Hz), then scaled by openness.
    const round = tri(c, 0, 500, 1100) + (c < 500 ? 1 : 0);
    const open = tri(c, 700, 1300, 2000);
    const front = tri(c, 1600, 2600, 3600) + (c >= 2600 ? 1 : 0);
    const total = round + open + front || 1;
    const w = { round: round / total, open: open / total, front: front / total };
    frames.push({
      aa: level * (0.35 + 0.65 * w.open),
      oh: level * 0.85 * w.round,
      ou: level * 0.5 * w.round,
      ee: level * 0.75 * w.front,
      ih: level * 0.45 * (w.front + 0.3 * w.open),
    });
  }
  return { fps, duration: samples.length / sampleRate, frames };
}

export class AvatarVisemeTrack {
  /** Decodes base64 audio (wav/mp3/ogg) with Web Audio and analyses it. Resolves null when it cannot be decoded. */
  static async fromBase64(audioBase64) {
    const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!audioBase64 || !Ctx) return null;
    const bytes = Uint8Array.from(atob(audioBase64), ch => ch.charCodeAt(0));
    const ctx = new Ctx(1, 1, 24000);
    const buffer = await ctx.decodeAudioData(bytes.buffer);
    const mono = new Float32Array(buffer.length);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
    }
    return analyzeVisemes(mono, buffer.sampleRate);
  }
}
