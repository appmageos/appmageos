// Replaces a file's whole content so that a failed write (disk full, no permission, power cut)
// leaves the old file as it was. The new bytes go to a temporary file beside it, which then takes
// its place. Where that would change what the file *is*, it is written in place instead:
//   - a name with several hard links, or something that is not a regular file;
//   - a folder that takes no new files although this file itself may be written;
//   - a name so long that the temporary file's name does not fit.
// A link is followed, a file's mode is kept, a read-only file stays refused, and a missing folder
// is an error (never created on the side). The file's folder is held open meanwhile (open-places.js),
// so nothing is written anywhere else when a folder is swapped for a link.
import { access, constants, lstat } from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { openFile, usingPlaces } from "./open-places.js";

const missing = (error) => { if (error?.code === "ENOENT") return null; throw error; };

/** `endings`: what the name of the file must end with, also of the one a link leads to. */
export async function replaceFileContent(filePath, content, encoding = "utf8", { endings = null } = {}) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, encoding);
  return usingPlaces(async (places) => {
    const { at } = await places.target(filePath);
    if (endings && [filePath, at].some((file) => !endings.includes(path.extname(file).toLowerCase()))) throw Object.assign(new Error(`Only a file with one of these endings is written: ${endings.join(", ")}`), { code: "WRONG_FILE_ENDING" });
    const inPlace = async () => {
      const handle = await openFile(at, constants.O_WRONLY | constants.O_CREAT);
      try { await handle.truncate(0); await handle.writeFile(bytes); } finally { await handle.close(); }
    };
    const before = await lstat(at).catch(missing);
    if (!before) return writeAtomic(at, bytes, { mode: 0o666, preserveMode: false });
    if (!before.isFile() || before.nlink > 1) return inPlace(); // refuses a link, a folder and a pipe
    await access(at, constants.W_OK);
    const folderTakesFiles = await access(path.dirname(at), constants.W_OK | constants.X_OK).then(() => true, () => false);
    if (!folderTakesFiles) return inPlace();
    try { return await writeAtomic(at, bytes, { preserveMode: true }); }
    catch (error) {
      // A name so long that the temporary file's name does not fit.
      if (error?.code === "ENAMETOOLONG") return inPlace();
      throw error;
    }
  });
}
