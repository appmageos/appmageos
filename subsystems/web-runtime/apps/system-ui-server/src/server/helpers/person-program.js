// Programs that the session server starts for the person, as if the person had started them (terminals).
// The server's own unit is protected from the kernel's OOM killer and a child inherits that, so a program that filled
// the memory was chosen last, and it counted as part of the server. Rules: terminal docs/usage.md, "A program that
// needs too much memory", and webkit-shell-memory-optimization-and-dialog-consolidation.md, "Policy now".
import { access } from "node:fs/promises";

/** oom_score_adj of a program of the person: what the user manager gives its units. */
const NORMAL_SCORE = 200;
const SYSTEMD_RUN = "/usr/bin/systemd-run";
// Only raises it, needs no privilege, and never keeps the program from starting. The program replaces the shell.
const RAISE_SCORE = `[ "$(cat /proc/self/oom_score_adj)" -lt ${NORMAL_SCORE} ] 2>/dev/null && echo ${NORMAL_SCORE} 2>/dev/null > /proc/self/oom_score_adj; exec "$@"`;

/** What one terminal may use. Less than everything, so that the limit is reached before the computer runs short:
 * then the kernel looks for a program to end in this area only. Percent of the memory and of the swap. */
export const TERMINAL_LIMITS = Object.freeze({ MemoryMax: "75%", MemorySwapMax: "25%" });

/** ARGV (a program and its arguments) with the memory score of an ordinary program. */
export function withNormalScore(argv) {
  return ["/bin/sh", "-c", RAISE_SCORE, "sh", ...argv];
}

/**
 * ARGV in a scope of its own below the person's systemd. systemd-run becomes the program: same process id, same
 * stdin and stdout. OOMPolicy=continue: systemd's default ends the whole scope when one program in it was ended.
 */
export function inOwnArea(argv, { unit, description, limits = TERMINAL_LIMITS, systemdRun = SYSTEMD_RUN }) {
  return [systemdRun, "--user", "--scope", "--quiet", "--collect", "--expand-environment=no", `--unit=${unit}`, `--description=${description}`,
    ...Object.entries({ ...limits, OOMPolicy: "continue", SendSIGHUP: "yes", TimeoutStopSec: "5s" }).map(([name, value]) => `--property=${name}=${value}`),
    "--", ...withNormalScore(argv)];
}

/** Whether the person's own systemd can be asked: it runs, and this process is the person. */
export async function hasOwnManager(uid, runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`) {
  if (process.getuid?.() !== Number(uid)) return false;
  return access(`${runtimeDir}/systemd/private`).then(() => true, () => false);
}
