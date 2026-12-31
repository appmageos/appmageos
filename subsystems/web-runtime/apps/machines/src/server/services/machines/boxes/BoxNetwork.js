import { access, constants, readFile, readdir } from "node:fs/promises";
import path from "node:path";

/** The network program of Boxes and Podman's setting that names it (mkosi.extra/usr/lib/appmage/box-network). */
export const BOX_NETWORK = "/usr/lib/appmage/box-network";
/** Written by the firewall once its rules for Boxes are in the kernel: the lowest group number they cover. */
export const BOX_RULES = "/run/appmage/box-network/groups-from";

// What a person reads (translated where it is shown); why it is so is the cause, for the log.
export const NOT_STARTED = "The firewall doesn't cover this Box's network. Restart the computer, then open the Box again.";
export const NOT_USED = "The firewall doesn't cover this Box's network. Stop the Box, then open it again.";
const refused = (message, cause) => Object.assign(new Error(message, { cause }), { code: "BOX_NETWORK_UNGUARDED" });

/** Podman's environment for Boxes. Without it Podman starts its own network program, which the firewall can't tell apart. */
export function boxNetworkEnvironment(folder = BOX_NETWORK) {
  return { CONTAINERS_CONF_OVERRIDE: path.join(folder, "containers.conf") };
}

/**
 * The real group number of the network program that serves this network namespace, or null when none does or when the
 * four numbers of the process (real, effective, saved, file system) aren't the same one.
 */
export async function networkProgramGroup(namespace, proc = "/proc") {
  for (const pid of (await readdir(proc)).filter(name => /^\d+$/u.test(name))) {
    // Most processes belong to somebody else or end meanwhile.
    const args = (await readFile(path.join(proc, pid, "cmdline"), "utf8").catch(() => "")).split("\0");
    if (args[args.indexOf("--netns") + 1] !== namespace || !args.includes("--netns")) continue;
    const groups = /^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/mu.exec(await readFile(path.join(proc, pid, "status"), "utf8").catch(() => ""));
    return groups && new Set(groups.slice(1)).size === 1 ? Number(groups[1]) : null;
  }
  return null;
}

const inspector = (run, id) => async format => (await run(["container", "inspect", "--format", format, id])).stdout.trim();

/** Is the network program of this container one that the firewall's rules for Boxes cover? */
async function isCovered(state, { proc, rules }) {
  const from = Number((await readFile(rules, "utf8").catch(() => "")).trim()); // no file: no rules, so not covered
  const group = await networkProgramGroup(await state("{{.NetworkSettings.SandboxKey}}"), proc);
  return Number.isSafeInteger(from) && from >= 1 && group !== null && group >= from;
}

/** A Box that runs already may have been started past startGuarded(), for example with Podman in Terminal. It isn't used then, and not ended: work may be open in it. */
export async function checkRunning(run, id, { online, proc = "/proc", rules = BOX_RULES } = {}) {
  if (online && !await isCovered(inspector(run, id), { proc, rules })) throw refused(NOT_USED, "Its network program is not one that the rules cover");
}

/**
 * Start a stopped container of a Box. With a network, Podman first makes everything ready (`init`); nothing of the Box runs
 * yet. Only when its network program is the one that the firewall's rules cover does the Box start.
 */
export async function startGuarded(run, id, { online, proc = "/proc", rules = BOX_RULES, folder = BOX_NETWORK } = {}) {
  if (!online) return run(["start", id]);
  await access(path.join(folder, "pasta"), constants.X_OK).catch(error => { throw refused(NOT_STARTED, error); });
  const state = inspector(run, id);
  // Left over from a start that was cut off between the two steps.
  if (await state("{{.State.Status}}") === "initialized") await run(["stop", id]);
  try {
    await run(["init", id]);
    if (!await isCovered(state, { proc, rules })) throw refused(NOT_STARTED, "Its network program is not one that the rules cover");
    return await run(["start", id]);
  } catch (error) {
    await run(["stop", id]).catch(() => {});
    throw error;
  }
}
