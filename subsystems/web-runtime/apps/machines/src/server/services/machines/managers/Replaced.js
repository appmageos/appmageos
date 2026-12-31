// Something new takes the place of something old: the old one goes only when the new one is on the disk. An engine's record is
// there at once, the files only up to half a minute later; if the power goes in between, nothing would be left of either.
// docs/usage.md, "Reaching a machine". tests/replaced.test.js finds a place that deletes without this.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { childEnvironment } from "@appmage/app-sdk/server";

const exec = promisify(execFile);

/** Everything written so far on the file system of FOLDER is on the disk when this resolves; it throws when that failed. Without a folder: on all of them. */
export async function writeOut(folder) {
  await exec("/usr/bin/sync", folder ? ["--file-system", folder] : [], { timeout: 600_000, env: childEnvironment() });
}

/** Deletes an instance that another one has replaced. If the new one can't be brought to the disk, the old one stays. */
export async function deleteReplaced(engine, name, options) {
  await (engine.writeOut ? engine.writeOut() : writeOut());   // Incus keeps its files where only root may look
  return await engine.deleteInstance(name, options);
}
