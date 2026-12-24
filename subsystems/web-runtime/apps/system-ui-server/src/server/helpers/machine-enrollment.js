// Giving up this computer's enrolment, for the two places that do it: a person leaves the account in
// their session (OSSupernet.detach), or the account removes the computer (the machine agent).
import { readFile, unlink } from "node:fs/promises";

// Root1's record of the machine id this computer gave up (machine_agent.py REMOVED).
export const MACHINE_REMOVED_PATH = "/var/lib/appmage/machine-removed.json";

/**
 * `clearRoot` has Root1 forget the enrolment and turn the mesh off, then `files` go. A file that is
 * already gone counts as done, so a repeat finishes what an earlier try left. `keepOnFailure`: the
 * files stay when Root1 failed, so this computer can still be reached to try again.
 * Returns what could not be done, in words; empty when everything is gone.
 */
export async function giveUpEnrollment({ clearRoot, files, keepOnFailure = false }) {
  const problems = [];
  await clearRoot().catch((error) => problems.push(`the machine agent could not be cleared: ${error.message}`));
  if (problems.length && keepOnFailure) return problems;
  for (const file of files) {
    await unlink(file).catch((error) => {
      if (error.code !== "ENOENT") problems.push(`${file.split("/").pop()} could not be removed: ${error.code || error.message}`);
    });
  }
  return problems;
}

/**
 * A session's own copy of an enrolment this computer gave up meanwhile (the home was closed then):
 * drop it, or this session would connect with it. Returns the machine id given up, or null.
 */
export async function dropRemovedEnrollment({ agentConfig, files, removedPath = MACHINE_REMOVED_PATH }) {
  const machineIn = async (file) => JSON.parse(await readFile(file, "utf8"))?.machineId || null;
  const removed = await machineIn(removedPath).catch(() => null);
  if (!removed) return null;
  if (await machineIn(agentConfig).catch(() => null) === removed) {
    for (const file of files) await unlink(file).catch(() => {});
  }
  return removed;
}
