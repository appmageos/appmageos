/**
 * The display scale of the sign-in screen (project/docs/architecture/specs/sign-in-screen-scale.md).
 *
 * After a person answers Keep in Settings > Display, the scale each of their screens has now is remembered for
 * this computer, and the sign-in screen starts with it. Root1 (SignInScaleSet, through the session agent) checks
 * who asks and stores it; this only says which connector has which scale.
 */

/** The steps Settings > Display offers; Root1 accepts only these (appmage_sign_in_scale.py STEPS). */
export const SIGN_IN_SCALES = Object.freeze([1, 1.25, 1.5, 1.75, 2]);

/**
 * @param {Array<{name:string, enabled?:boolean, scale?:number}>} displays the screens as the compositor has them now
 * @returns {Array<{output:string, scale:number}>} the screens to remember: switched on, with one of the offered steps
 */
export function keptScreens(displays) {
  return (Array.isArray(displays) ? displays : []).flatMap(display => {
    const scale = SIGN_IN_SCALES.find(step => Math.abs(step - Number(display?.scale)) < 0.005);
    return display?.enabled && scale && typeof display.name === "string" ? [{ output: display.name, scale }] : [];
  }).slice(0, 8);
}

/**
 * Remember them. Never throws: the display change itself is already kept, and the sign-in screen falls back to its
 * normal size.
 * @returns {Promise<{ok:boolean, saved?:string[], code?:string}>}
 */
export async function rememberSignInScale({ displays, root1, log }) {
  const screens = keptScreens(displays);
  if (!screens.length) return { ok: false, code: "NO_SCREENS" };
  try {
    const result = await root1.run(["sign-in-scale-set", JSON.stringify({ screens })], { timeout: 15_000, domain: "Sign-in screen scale" });
    return { ok: true, saved: Array.isArray(result?.saved) ? result.saved : [] };
  } catch (error) {
    log?.warn?.("display.sign-in-scale.not-saved", { error: error.message });
    return { ok: false, code: "NOT_SAVED" };
  }
}
