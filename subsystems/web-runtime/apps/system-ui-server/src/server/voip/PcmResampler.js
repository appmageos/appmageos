// Mono s16le resampling for the phone media path (Assistant phone calls design §9.2, defect 8).
// Nearest-neighbour picking aliased: converting the call's 48 kHz audio to the 16 kHz the
// speech-to-text takes folded everything above 8 kHz back into the speech band, which costs
// accuracy on lines that are already hard to hear. This low-pass filters before decimating (a
// windowed-sinc FIR, cutoff just below the new Nyquist) and interpolates linearly between samples.
// It keeps state across frames, so 20 ms frames join without clicks: one instance per stream.
const TAPS = 63;

function lowPass(cutoff, taps = TAPS) {
  const h = new Float64Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const x = i - mid;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1)); // Hamming
    h[i] = sinc * window;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum; // unity gain at DC
  return h;
}

export class PcmResampler {
  constructor(fromRate, toRate) {
    this.fromRate = Number(fromRate);
    this.toRate = Number(toRate);
    this.step = this.fromRate / this.toRate;
    // Only downsampling needs the anti-alias filter; cutoff at 90 % of the new Nyquist.
    this.filter = this.toRate < this.fromRate ? lowPass((0.45 * this.toRate) / this.fromRate) : null;
    this.history = new Float64Array(this.filter ? this.filter.length - 1 : 0);
    this.position = 0; // where the next output sample falls, in input samples from this frame's start
    this.previous = 0; // the last (filtered) input sample of the previous frame
  }

  /** One frame of s16le mono in, the same stretch of audio at the new rate out. */
  process(pcm) {
    if (this.fromRate === this.toRate) return Buffer.from(pcm);
    const n = Math.floor(pcm.length / 2);
    if (!n) return Buffer.alloc(0);
    const input = new Float64Array(n);
    for (let i = 0; i < n; i++) input[i] = pcm.readInt16LE(i * 2);
    const y = this.filter ? this._filter(input) : input;
    const out = [];
    let t = this.position;
    for (; t <= n - 1; t += this.step) {
      const i0 = Math.floor(t);
      const frac = t - i0;
      const a = i0 < 0 ? this.previous : y[i0];
      const b = i0 + 1 <= n - 1 ? y[i0 + 1] : a;
      out.push(a + (b - a) * frac);
    }
    this.position = t - n;
    this.previous = y[n - 1];
    const buffer = Buffer.alloc(out.length * 2);
    for (let i = 0; i < out.length; i++) buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i]))), i * 2);
    return buffer;
  }

  _filter(input) {
    const h = this.filter;
    const k = h.length;
    const hist = this.history;
    const total = hist.length + input.length;
    const joined = new Float64Array(total);
    joined.set(hist, 0);
    joined.set(input, hist.length);
    const out = new Float64Array(input.length);
    for (let i = 0; i < input.length; i++) {
      let acc = 0;
      const base = i + k - 1;
      for (let j = 0; j < k; j++) acc += h[j] * joined[base - j];
      out[i] = acc;
    }
    this.history = joined.slice(total - hist.length);
    return out;
  }
}
