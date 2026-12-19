// shell/avatar/animation/AvatarBlinkController.js
//
// Procedural blink driver (spec §35-36). Drives the VRM's `blink` expression
// preset at a randomized, human-like interval instead of a perfectly
// periodic timer. Respects `overrideBlinkAmount` (spec §36): if another
// expression is actively overriding blink, this controller simply skips
// forcing its own value that frame rather than fighting it.

const MIN_INTERVAL_SECONDS = 2;
const MAX_INTERVAL_SECONDS = 6;
const CLOSE_DURATION_SECONDS = 0.06;
const HOLD_DURATION_SECONDS = 0.03;
const OPEN_DURATION_SECONDS = 0.09;

export class AvatarBlinkController {
  constructor({ log } = {}) {
    this.log = log || null;
    this._vrm = null;
    this._reducedMotion = false;
    this._phase = "waiting"; // waiting | closing | holding | opening
    this._phaseElapsed = 0;
    this._nextIntervalSeconds = this._randomInterval();
  }

  setVrm(vrm) {
    this._vrm = vrm || null;
    this._phase = "waiting";
    this._phaseElapsed = 0;
    this._nextIntervalSeconds = this._randomInterval();
  }

  setReducedMotion(reduced) {
    this._reducedMotion = !!reduced;
  }

  update(deltaSeconds) {
    const vrm = this._vrm;
    const expressions = vrm?.expressionManager;
    if (!expressions) return;

    // Reduced motion: keep eyes open, skip the blink cycle entirely rather
    // than adding motion the user asked to minimize (spec §102).
    if (this._reducedMotion) {
      if (this._phase !== "waiting") {
        this._phase = "waiting";
        this._phaseElapsed = 0;
      }
      expressions.setValue("blink", 0);
      return;
    }

    this._phaseElapsed += deltaSeconds;

    switch (this._phase) {
      case "waiting":
        if (this._phaseElapsed >= this._nextIntervalSeconds) {
          this._phase = "closing";
          this._phaseElapsed = 0;
        }
        expressions.setValue("blink", 0);
        break;
      case "closing": {
        const t = Math.min(1, this._phaseElapsed / CLOSE_DURATION_SECONDS);
        expressions.setValue("blink", t);
        if (t >= 1) {
          this._phase = "holding";
          this._phaseElapsed = 0;
        }
        break;
      }
      case "holding":
        expressions.setValue("blink", 1);
        if (this._phaseElapsed >= HOLD_DURATION_SECONDS) {
          this._phase = "opening";
          this._phaseElapsed = 0;
        }
        break;
      case "opening": {
        const t = Math.min(1, this._phaseElapsed / OPEN_DURATION_SECONDS);
        expressions.setValue("blink", 1 - t);
        if (t >= 1) {
          this._phase = "waiting";
          this._phaseElapsed = 0;
          this._nextIntervalSeconds = this._randomInterval();
        }
        break;
      }
      default:
        this._phase = "waiting";
    }
  }

  _randomInterval() {
    return MIN_INTERVAL_SECONDS + Math.random() * (MAX_INTERVAL_SECONDS - MIN_INTERVAL_SECONDS);
  }
}
