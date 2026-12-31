// Cloud drives (rclone mounts). A file there is written into a cache on this computer and uploaded later, and rclone says
// "yes" to a sync before either is safe. So that yes confirms nothing, and a move waits until the service lists the copy.
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DRIVE = /^\/run\/appmage\/cloud-drives\/(\d+)\/([0-9a-f-]{36})(?:\/(.*))?$/u;
const BATCH = 50; // as many as Root1 answers at once
const FIRST_MS = 2_000, LONGEST_MS = 30_000;
const GIVE_UP_MS = 24 * 60 * 60_000; // the original stays then, and so does the upload's place in the queue
const NO_ANSWERS = 10; // the drive was turned off, or cannot be asked
const NOT_THERE = 5; // nothing is waiting any more, and the service still does not have it

/** True when `place` is on an rclone mount, the system's or a person's own. */
export async function onRclone(place, { mounts = "/proc/self/mountinfo" } = {}) {
  const { dev } = await stat(place);
  const id = os.type() === "Linux" ? `${((dev >>> 8) & 0xfff)}:${(dev & 0xff) | ((dev >>> 12) & 0xfff00)}` : "";
  const text = await readFile(mounts, "utf8").catch(() => "");
  return text.split("\n").some((line) => { const [mount, type] = line.split(" - "); return mount.split(" ")[2] === id && /^fuse\.rclone(?: |$)/u.test(type || ""); });
}

/** One spelling for all names that a cloud service may take for the same. */
export const alike = (name) => name.normalize("NFC").toLowerCase();

/**
 * The name in this folder that a cloud service may take for `target`'s: many (OneDrive, for one) do not tell capitals
 * apart, but rclone does, so a lookup of "report.pdf" finds nothing where "Report.pdf" would be replaced. The same for
 * the forms of an accent. `source` itself does not count: "report.pdf" can be renamed to "Report.pdf". null: it is free.
 */
export async function takenOnCloud(target, source = null) {
  const folder = path.dirname(target), name = alike(path.basename(target));
  const own = source && await realpath(path.dirname(source)) === await realpath(folder) ? path.basename(source) : null;
  return (await readdir(`${folder}/.`)).find((entry) => entry !== own && alike(entry) === name) ?? null;
}

/** The cloud drive a real folder is on: { driveId, folder } (folder: its path inside the drive), or null. */
export function cloudDriveOf(folder, uid = process.getuid?.()) {
  const found = DRIVE.exec(folder);
  return found && Number(found[1]) === uid ? { driveId: found[2], folder: found[3] || "" } : null;
}

/**
 * Waits until the service has each of `items` ({ name, files, bytes, uploaded(), lost() }). `ask(paths)` answers what the drive
 * says (drive_uploads.py). `uploaded` runs when the number and size of the files there are right; `lost` when nothing waits
 * any more and they are not. Items that are left when it ends (cancelled, no answer, a day) are still waiting.
 */
export async function waitForUploads(items, { ask, folder = "", controls, onWaiting = () => {}, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const waiting = items.map((item) => ({ item, at: folder ? `${folder}/${item.name}` : item.name, missing: 0 }));
  const end = now() + GIVE_UP_MS;
  let pause = FIRST_MS, unanswered = 0;
  while (waiting.length && now() < end && unanswered < NO_ANSWERS) {
    onWaiting(waiting.length);
    for (let slept = 0; slept < pause; slept += 500) { await controls.checkpoint(); await sleep(500); }
    await controls.checkpoint();
    const batch = waiting.splice(0, BATCH);
    const answer = await ask(batch.map(({ at }) => at)).catch(() => null);
    unanswered = answer ? 0 : unanswered + 1;
    let done = 0;
    for (const entry of batch) {
      const said = answer?.[entry.at];
      if (said?.state === "uploaded" && said.files === entry.item.files && said.bytes === entry.item.bytes) { await entry.item.uploaded(); done += 1; }
      else if (said && said.state !== "waiting" && (entry.missing += 1) >= NOT_THERE) { entry.item.lost(); done += 1; }
      else waiting.push(entry);
    }
    // What the drive did not get to is asked first the next time, so one slow folder does not hold up the others.
    if (!done && waiting.length > 1) waiting.push(waiting.shift());
    pause = done ? FIRST_MS : Math.min(pause * 1.5, LONGEST_MS);
  }
}
