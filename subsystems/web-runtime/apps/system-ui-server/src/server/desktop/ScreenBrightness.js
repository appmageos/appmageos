// The brightness of the screen, set by logind for the session at the screen. The session server runs outside every
// login session, so logind can't tell by itself which one is meant: the account's session is named by its path.
// logind takes it only from the session's own account, and only while that session is in front.
import { parseBacklight, READ_BACKLIGHT } from "../helpers/backlight.js";
import { systemInterface } from "../helpers/system-bus.js";

const LOGIN1 = "org.freedesktop.login1";
const DEADLINE_MS = 5_000;

/** Nothing makes a screen darker than this, in percent: on many computers 0 is black, and a black screen can't be read to undo it. */
export const DARKEST = 5;

export const NO_BACKLIGHT = "This computer has no screen whose brightness can be set.";
export const NOT_IN_FRONT = "The brightness can be changed only by the account that is at the screen.";

/**
 * Sets the brightness, 0 to 100; less than the darkest gives the darkest. Throws a sentence for the person when it can't be done.
 * `run` runs a program for the account and answers { success, stdout }.
 */
export async function setScreenBrightness(percent, { run, ...rest } = {}) {
  const device = parseBacklight((await run(READ_BACKLIGHT))?.stdout);
  if (!device) throw new Error(NO_BACKLIGHT);
  // One step always stays: on a screen with few of them the darkest percentage is none.
  return setBacklightSteps(device.name, Math.max(1, Math.round(device.max * Math.max(DARKEST, percent) / 100)), rest);
}

/** Sets this screen to a number of its own steps; the brightness keys count in them. Throws like the one above. */
export async function setBacklightSteps(name, steps, { uid = process.getuid?.() ?? 0, open = systemInterface } = {}) {
  const at = (path, iface) => open(LOGIN1, path, iface, { timeoutMs: DEADLINE_MS });
  const listed = (await (await at("/org/freedesktop/login1", `${LOGIN1}.Manager`)).ListSessions()).filter(([, owner, , seat]) => Number(owner) === uid && seat);
  for (const [, , , , path] of listed) {
    let properties;
    try { properties = await (await at(path, "org.freedesktop.DBus.Properties")).GetAll(`${LOGIN1}.Session`); } catch { continue; } // just ended
    if ((properties.Active?.value ?? properties.Active) !== true) continue;
    const session = await at(path, `${LOGIN1}.Session`);
    try { return void await session.SetBrightness("backlight", name, steps); } catch (error) {
      // logind checks once more; its own words are for programs. Another reason is passed on as it is.
      if (/foreground/iu.test(error?.message)) throw new Error(NOT_IN_FRONT, { cause: error });
      throw error;
    }
  }
  throw new Error(NOT_IN_FRONT);
}
