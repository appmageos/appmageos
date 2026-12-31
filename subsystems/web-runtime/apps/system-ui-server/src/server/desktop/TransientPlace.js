/** A compositor that does not answer must not hold back the launcher. */
const READ_MS = 400;

/**
 * Which monitor an overlay opens on: the one it was called from.
 * - `source.surface`: the shell window that was clicked or hovered (a panel, the desktop). The shell knows its monitor.
 * - `windowOutput`: the monitor of the app window that asked.
 * - neither (the keyboard, the Assistant, a prompt): the active monitor, read from the compositor now. The kept
 *   state can be older: a change of active monitor alone sends no event.
 * @returns {Promise<{surface: string} | {output: string} | null>} null when unknown: the overlay stays where it is
 */
export async function transientPlace({ source = {}, windowOutput = null, compositor = null, readMs = READ_MS, component = null } = {}) {
  // Where only the main monitor has workspaces, their overview is there, whichever panel was clicked.
  const { workspaceMode, mainOutput } = compositor?.state || {};
  if (component === "workspaces" && workspaceMode === "main" && mainOutput) return { output: mainOutput };
  if (source?.surface) {
    // Not waited for: the panel's other parts (its workspaces, the overview) then show the clicked monitor too.
    compositor?.refresh?.()?.catch?.(() => {});
    return { surface: source.surface };
  }
  if (windowOutput) return { output: windowOutput };
  if (!compositor?.refresh) return null;
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), readMs); });
  const state = await Promise.race([compositor.refresh().catch(() => null), late]);
  clearTimeout(timer);
  const output = (state || compositor.state)?.activeOutput;
  return output ? { output } : null;
}
