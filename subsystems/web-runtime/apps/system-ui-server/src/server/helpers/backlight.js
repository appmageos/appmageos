// Reads the brightness of the computer's own screen. It is set in desktop/ScreenBrightness.js.
// Only a screen's backlight counts: without the class, brightnessctl takes any light, also the one of Caps Lock.
const BACKLIGHT = ["brightnessctl", "--machine-readable", "--class=backlight"];

export const READ_BACKLIGHT = Object.freeze([...BACKLIGHT, "info"]);

/** What brightnessctl says about it: { name, raw, max, percent }, or null when the computer has no such screen. */
export function parseBacklight(text) {
  const [name, kind, now, , most] = String(text || "").trim().split("\n")[0].split(",");
  const raw = Number.parseInt(now, 10), max = Number.parseInt(most, 10);
  return name && kind === "backlight" && raw >= 0 && max > 0 ? { name, raw, max, percent: Math.round((raw / max) * 100) } : null;
}
