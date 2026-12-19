// The Calculator's window size follows its mode, like a pocket calculator that unfolds.
//
// Each mode has a compact default size; showing the history tape adds its width. The window only
// follows the mode while the person has not sized it themselves: once they resize it (or it opens
// at a remembered size), it stays put and the layout adapts inside it instead.

export const CALCULATOR_MODE_SIZES = Object.freeze({
  standard: Object.freeze({ width: 360, height: 580 }),
  scientific: Object.freeze({ width: 600, height: 580 }),
  tape: 280
});

/** The default window size for a mode: { scientific, history } booleans. */
export function calculatorWindowSize({ scientific = false, history = false } = {}) {
  const base = scientific ? CALCULATOR_MODE_SIZES.scientific : CALCULATOR_MODE_SIZES.standard;
  return { width: base.width + (history ? CALCULATOR_MODE_SIZES.tape : 0), height: base.height };
}

const TOLERANCE = 16; // window borders and rounding between the requested and the real size

export class CalculatorWindowSizer {
  /**
   * @param {{ request: (w: number, h: number) => boolean, current: () => {width: number, height: number}, initial?: {width: number, height: number} }} options
   * `initial` is the size the window opened at by default (the manifest's); a window that opened
   * at any other size was sized by the person or restored, and is left alone.
   */
  constructor({ request, current, initial = CALCULATOR_MODE_SIZES.standard }) {
    this.request = request;
    this.current = current;
    this.lastAuto = initial ? { width: initial.width, height: initial.height } : null;
  }

  /** True while the window is still at the size this sizer (or the launch) last gave it. */
  isUntouched() {
    if (!this.lastAuto) return false;
    const now = this.current();
    return Math.abs(now.width - this.lastAuto.width) <= TOLERANCE && Math.abs(now.height - this.lastAuto.height) <= TOLERANCE;
  }

  /** Follow a mode change. Returns the size asked for, or null when the window is left as it is. */
  fit(mode) {
    const now = this.current();
    if (!(now.width > 0 && now.height > 0)) return null; // not laid out yet: decide later
    if (!this.isUntouched()) {
      this.lastAuto = null;
      return null;
    }
    const size = calculatorWindowSize(mode);
    if (Math.abs(size.width - this.lastAuto.width) <= 1 && Math.abs(size.height - this.lastAuto.height) <= 1) return null;
    if (!this.request(size.width, size.height)) return null;
    this.lastAuto = size;
    return size;
  }
}
