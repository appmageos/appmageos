/**
 * Bounds what a launched app can write to the journal. systemd's LogRateLimit* cannot do it:
 * only the system manager exports those to journald (unit_export_state_files, v262), so they are
 * ignored on user units, and a Flatpak app leaves its launch unit for its own scope anyway.
 * The limit sits on the app's stderr instead, which the app keeps wherever it moves.
 *
 * Each window passes `max` lines. Past that, lines are counted and the last `keep` are written
 * when the window ends or the app exits, so a crash message after a flood is still recorded.
 *
 * The script is fixed; the numbers and the app's own command reach it as arguments, never as text.
 * One line: systemd keeps the command in the description of the unit.
 */
const STDERR_LIMIT = "max=$1 win=$2 keep=$3; shift 3; "
  + "command -v awk >/dev/null && exec 2> >(LC_ALL=C exec awk -v max=\"$max\" -v win=\"$win\" -v keep=\"$keep\" '"
  + 'function tail(  i) { if (dropped) { '
  + 'printf "[app output] %d more lines were not logged one by one; the last ones:\\n", dropped; '
  + 'for (i = (dropped > keep ? dropped - keep + 1 : 1); i <= dropped; i++) print last[i % keep]; '
  + 'fflush() } dropped = 0 } '
  + 'BEGIN { while ((getline line) > 0) { now = systime(); '
  + 'if (now - start >= win) { tail(); start = now; n = 0 } '
  + 'if (n < max) { n++; print line; fflush() } else { dropped++; last[dropped % keep] = line } } '
  + "tail() }' >&2); exec \"$@\"";

/** The command that runs ARGV (a program and its arguments) with its stderr limited. The app replaces the shell,
 * so it stays the unit's main process. Without awk the app runs with its stderr unchanged. */
export function withStderrLimit(argv, { max = 200, windowSeconds = 30, keep = 20 } = {}) {
  return ["bash", "-c", STDERR_LIMIT, "bash", String(max), String(windowSeconds), String(keep), ...argv];
}
