// WholeFileWrite -- how an app stores finished bytes (a picture, a drawing, an export). The file is
// replaced whole and its checksum is read back from the disk, so a full disk, a lost permission or
// a crash leaves the file that was there before.
//
//   const { sha256, bytes } = await writeWholeFile({ rpc, filePath, bytes, createOnly });
//   const stamp = await fileStamp(rpc, filePath);     // what is on disk now
//   sameFile(stampWhenOpened, stamp)                  // did another window or app change it?
//
// Up to one verified write (8 MB) goes in one call; more goes in pieces to a private temporary file
// that is published at the end. That way is open in the home folder, on a disk the person plugged in and
// for a file they chose in the save window. Anywhere else (a file that was opened from another disk and
// is saved in place) a file goes through the ordinary whole-file write up to what one message holds, and
// is refused with OUTSIDE_HOME_TOO_LARGE above that. A recording that is still being produced uses Camera's
// ChunkedFileWriter instead.
import { contractError } from "./ApplicationContract.js";

export const ONE_WRITE_BYTES = 8 * 1024 * 1024;
/** The most one message to the file service holds (16 MB of base64 and its envelope). */
const ONE_MESSAGE_BYTES = 11 * 1024 * 1024;
const PIECE_BYTES = 1024 * 1024;

export function base64Bytes(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

export async function sha256Of(bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("")}`;
}

export async function writeWholeFile({ rpc, filePath, bytes, createOnly = false }) {
  if (!bytes?.length) throw contractError("EMPTY_CONTENT", "There is nothing to write");
  const expectedSha256 = await sha256Of(bytes);
  const result = bytes.length <= ONE_WRITE_BYTES
    ? await rpc("FileManagerRpc.writeFileVerified", { filePath, contentBase64: base64Bytes(bytes), expectedSha256, createOnly })
    : await writeInPieces({ rpc, filePath, bytes, createOnly, expectedSha256 });
  if (result?.success !== true || result.sha256 !== expectedSha256 || result.bytes !== bytes.length) {
    throw contractError("DURABLE_VERIFY_FAILED", "The written file was not confirmed");
  }
  return { sha256: expectedSha256, bytes: bytes.length };
}

async function writeInPieces({ rpc, filePath, bytes, createOnly, expectedSha256 }) {
  let upload;
  try { upload = await rpc("FileManagerRpc.beginUpload", { filePath, createOnly, expectedBytes: bytes.length }); }
  catch (error) {
    if (error?.code !== "PATH_OUTSIDE_HOME") throw error;
    if (bytes.length > ONE_MESSAGE_BYTES || createOnly) throw contractError("OUTSIDE_HOME_TOO_LARGE", "A file this large can be written there only after the person chose the place in the save window");
    await rpc("FileManagerRpc.writeFile", { filePath, content: base64Bytes(bytes), encoding: "base64" });
    const { sha256, size } = await rpc("FileManagerRpc.getFileDigest", { filePath, large: true });
    return { success: true, sha256, bytes: size };
  }
  const { uploadId, chunkMaxBytes } = upload;
  const size = Math.min(PIECE_BYTES, Number(chunkMaxBytes) || PIECE_BYTES);
  try {
    for (let index = 0, offset = 0; offset < bytes.length; index += 1, offset += size) {
      const piece = bytes.subarray(offset, offset + size);
      await rpc("FileManagerRpc.appendUpload", { uploadId, index, contentBase64: base64Bytes(piece), chunkSha256: await sha256Of(piece) });
    }
    return await rpc("FileManagerRpc.finishUpload", { uploadId, expectedBytes: bytes.length, expectedSha256 });
  } catch (error) {
    await Promise.resolve(rpc("FileManagerRpc.abortUpload", { uploadId })).catch(() => {});
    throw error;
  }
}

/** The file on disk now, of any size: { sha256 }, { missing: true }, { changing: true } (being written), or null when that can't be told. */
export async function fileStamp(rpc, filePath) {
  try {
    const { sha256 } = await rpc("FileManagerRpc.getFileDigest", { filePath, large: true }) || {};
    return sha256 ? { sha256 } : null;
  } catch (error) {
    if (error?.code === "FILE_CHANGED") return { changing: true };
    return error?.code === "ENOENT" || /ENOENT|does not exist/u.test(error?.message || "") ? { missing: true } : null;
  }
}

/** False only when both are known and differ: a file that is gone is no conflict. */
export function sameFile(before, now) {
  return !before?.sha256 || !now?.sha256 || before.sha256 === now.sha256;
}

/**
 * Before a save over a file that was opened a while ago: another window, another app or a sync may
 * have written it since, and a save would undo that without a word. When that can't be told, it asks too. `stamp` is what was on disk when
 * this window opened or last saved it. Answers "write", "save-as" (keep both) or null (don't save).
 * Without a person to ask it throws FILE_CHANGED.
 */
export async function askIfChangedOnDisk(app, { filePath, title, stamp, interactive = true }) {
  if (!stamp?.sha256) return "write";
  const now = await fileStamp((method, params) => app.rpc(method, params), filePath);
  if (now && !now.changing && sameFile(stamp, now)) return "write";
  if (!interactive) throw contractError("FILE_CHANGED", now ? "The file was changed by another window or app since it was opened; open it again, or save under another name"
    : "It could not be checked whether the file was changed since it was opened; save under another name");
  const words = now ? app.t("“{name}” was changed by another window or app since you opened it. Replacing it loses those changes.", { name: title })
    : app.t("It could not be checked whether “{name}” was changed by another window or app since you opened it. Replacing it may lose such changes.", { name: title });
  const answer = await app.showDialog("choice", words, {
    title: now ? app.t("The file has changed") : app.t("The file could not be checked"), isDestructive: true, humanOnly: true,
    actions: [
      { id: "cancel", value: "cancel", label: app.t("Cancel") },
      { id: "replace", value: "write", label: app.t("Replace"), tone: "danger" },
      { id: "save-as", value: "save-as", label: app.t("Save As…"), primary: true },
    ],
  });
  return answer === "write" || answer === "save-as" ? answer : null;
}
