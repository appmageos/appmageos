// Ends the WhatsApp bridge of one account for certain. It is known by its command line (its script and its socket), so a
// bridge that an earlier session server left running is found too.
import { readdir, readFile } from "node:fs/promises";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The processes that run a bridge for this socket. One that has ended has no command line any more. */
async function bridgePids(socketPath) {
  const pids = (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/u.test(name));
  const found = await Promise.all(pids.map(async (pid) => {
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
    return args.some((arg) => arg.endsWith("/bridge-server.js")) && args[args.indexOf("--socket") + 1] === socketPath ? Number(pid) : null;
  }));
  return found.filter((pid) => pid && pid !== process.pid);
}

/**
 * Asks them to end, and makes them after a moment.
 * @returns {Promise<{ ended: number[], left: number[] }>}
 */
export async function endBridgeProcesses(socketPath, { graceMs = 1500 } = {}) {
  const before = await bridgePids(socketPath);
  let left = before;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const pid of left) try { process.kill(pid, signal); } catch { /* it has just ended */ }
    for (const end = Date.now() + graceMs; left.length && Date.now() < end; left = await bridgePids(socketPath)) await pause(50);
    if (!left.length) break;
  }
  return { ended: before.filter((pid) => !left.includes(pid)), left };
}
