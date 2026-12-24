// Does the compositor still hold the screen lock although no lock screen runs? The compositor cannot be asked, so
// the lock screen leaves a mark while it holds the lock (shell/src/lock_mark.rs, which removes it as part of
// unlocking). It names the compositor's process: a mark of an earlier sign-in counts for nothing.
//
// Any program of the account can remove the mark, as it can change logind's LockedHint. Use it for nothing
// stronger than that hint.
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";

const LONGEST = 64;

/** "held", "none", or "damaged" when there is something else in its place. */
export async function screenLockMark({ runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, readStat = (pid) => readFile(`/proc/${pid}/stat`, "utf8") } = {}) {
  let text;
  try {
    const file = await open(path.join(runtimeDir, "appmage/screen-locked"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return "damaged";
      const { buffer, bytesRead } = await file.read(Buffer.alloc(LONGEST), 0, LONGEST, 0);
      text = buffer.toString("latin1", 0, bytesRead);
    } finally { await file.close(); }
  } catch (error) {
    return error?.code === "ENOENT" ? "none" : "damaged";
  }
  const [, pid, start] = /^([1-9]\d{0,9}) (\d{1,20})\n$/u.exec(text) || [];
  if (!pid) return "damaged";
  const stat = await readStat(pid).catch(() => "");
  // Field 22, counted after the name, which may contain spaces and brackets.
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === start ? "held" : "none";
}
