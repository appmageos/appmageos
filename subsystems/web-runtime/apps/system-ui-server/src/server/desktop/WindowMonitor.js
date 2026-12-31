// A window on another monitor: the one a person names ("the main one", "the one on the left", "the Dell"), found in
// the list of monitors, and the move itself. The compositor does the moving (appmage/move-to-output) and keeps the
// window's share of the screen; the shortcuts, the window menu, placeWindow and the Assistant all come through here.
import { placedOutputs } from "../helpers/os-config/PanelLayout.js";

export const MONITOR_DIRECTIONS = Object.freeze(["left", "right", "up", "down", "next"]);
const WORDS = Object.freeze({ above: "up", top: "up", below: "down", bottom: "down", other: "next", second: "next" });

/** The monitors that show a picture of their own: [{name, description, main}]. */
export async function monitorsOf(appServer) {
  const config = await appServer.getService("OSConfigurationService");
  const [displays, settings] = await Promise.all([config.getDisplays(), config.getSettings("display")]);
  return placedOutputs(displays, settings);
}

/** {output} or {direction} for what was asked; {error} with the names there are when it is neither. */
export function pickMonitor(outputs, wanted) {
  const text = String(wanted ?? "").trim().toLowerCase();
  const said = text.replace(/^the\s+/u, "").replace(/\s+(one|monitor|display|screen)$/u, "").trim();
  const exact = outputs.find((o) => o.name.toLowerCase() === text);
  if (exact) return { output: exact.name };
  if (said === "main" || said === "primary") {
    const main = outputs.find((o) => o.main);
    if (main) return { output: main.name };
  }
  const direction = WORDS[said] || said;
  if (MONITOR_DIRECTIONS.includes(direction)) return { direction };
  const like = said ? outputs.filter((o) => String(o.description || "").toLowerCase().includes(said)) : [];
  if (like.length === 1) return { output: like[0].name };
  const names = outputs.map((o) => `${o.name}${o.description ? ` (${o.description})` : ""}`).join(", ");
  return { error: `${like.length ? "Several monitors are" : "No monitor is"} called "${wanted}". There are: ${names || "none known"}.` };
}

/**
 * Moves the window with this compositor view id (without one, the window in front) and answers where it is.
 * `focus`: it also gets the keyboard, as after a shortcut.
 */
export async function moveToMonitor(compositor, { id, focus = false, ...target }) {
  const reply = await compositor.call("appmage/move-to-output", { ...(id === undefined ? {} : { id }), ...target, focus });
  if (!reply || reply.error) return { ok: false, verified: false, code: "COMPOSITOR_REFUSED", error: String(reply?.error || "The window was not moved.") };
  if (target.direction && !reply.moved) return { ok: false, verified: true, code: "NO_MONITOR_THERE", error: `There is no other monitor (${target.direction}).`, monitor: reply.output };
  if (target.output && reply.output !== target.output) return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `The window didn't reach ${target.output}.`, monitor: reply.output };
  return { ok: true, verified: true, monitor: reply.output, moved: Boolean(reply.moved) };
}
