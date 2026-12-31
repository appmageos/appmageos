// Why a copy, move, delete or USB disk action did not work, in the person's language. One place for the Files window,
// Settings, and the session server's task list and notifications (serverText has the same signature as t).
// An unknown code is shown as itself inside a sentence, never as a raw error text.
export function fileReason(t, code) {
  switch (code) {
    case "ENOSPC": case "EDQUOT": return t("there is not enough free space");
    case "EACCES": case "EPERM": return t("you do not have permission");
    case "EROFS": return t("the disk is read-only");
    case "EIO": case "ENODEV": case "ENXIO": case "ENOTCONN": case "ESTALE": return t("the disk stopped answering or was removed");
    case "TARGET_EXISTS": case "EEXIST": case "ENOTEMPTY": case "EISDIR": case "ENOTDIR": return t("an item with this name already exists there");
    case "SOURCE_MISSING": case "ENOENT": return t("the item is no longer there");
    case "SOURCE_CHANGED": return t("the original changed during the copy");
    case "SOURCE_NOT_REMOVED": case "SOURCE_PARTIALLY_REMOVED": case "SOURCE_REMOVE_FAILED": return t("the copy is complete, but the original could not be removed");
    case "FILE_TOO_LARGE": case "EFBIG": return t("this disk cannot hold a file larger than 4 GB");
    case "LINKS_UNSUPPORTED": return t("this disk cannot hold links");
    case "INVALID_NAME": return t("a name can't be empty, contain a slash or be longer than 255 characters");
    case "EINVAL": case "ENAMETOOLONG": case "EILSEQ": return t("this disk does not accept the name");
    case "UNSUPPORTED_ENTRY": return t("it contains an item that cannot be copied");
    case "CONTENT_MISMATCH": return t("the copy on the disk was damaged; the original was kept");
    case "VERIFICATION_UNAVAILABLE": return t("the copy could not be checked; the original was kept");
    case "SOURCE_KEPT": return t("the copy is there, but the disk did not confirm it, so the original was kept");
    case "UPLOAD_PENDING": return t("the copy is there and is still being uploaded, so the original was kept");
    case "UPLOAD_FAILED": return t("the copy did not reach the cloud drive, so the original was kept");
    case "PUBLISHED_NOT_DURABLE": return t("it is in place, but the disk did not confirm it; check it before you remove the disk");
    case "MOVE_INTO_SELF": return t("a folder cannot be put into itself");
    case "SAME_PATH": case "SAME_FILE": return t("the item is already in that folder");
    case "DESTINATION_MISSING": return t("the destination folder no longer exists");
    case "ARCHIVE_TOOL_FAILED": case "ARCHIVE_FAILED": return t("the archive could not be read or written");
    case "TOO_LARGE": return t("it is too large");
    case "TOO_MANY_ENTRIES": return t("it contains too many items");
    case "CROSS_DEVICE_DIRECTORY": return t("a folder on this disk cannot go to the Trash; delete it permanently instead");
    case "TRASH_METADATA_INVALID": return t("the note of where it came from can't be read, so it stays in the Trash");
    case "EBUSY": case "ETXTBSY": return t("a program is using it");
    default: return t("error {code}", { code: String(code || "UNKNOWN").replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 40) || "UNKNOWN" });
  }
}

const DONE = new Set(["copied", "moved", "deleted", "absent", "created", "extracted", "skipped"]);

/** Moved or copied, but a disk error came after it: neither done nor failed. */
const notConfirmed = item => ["copied-not-confirmed", "moved-not-confirmed"].includes(item?.state);

/** What became of a group: how many worked, how many were cancelled, and the first one that did not work. */
export function fileOutcome(results) {
  const list = Array.isArray(results) ? results : [];
  const failed = list.filter(item => !DONE.has(item?.state) && item?.state !== "cancelled");
  const first = failed.find(item => !notConfirmed(item)) || failed[0];
  return {
    total: list.length, done: list.filter(item => DONE.has(item?.state) || notConfirmed(item)).length,
    failed: failed.length, notConfirmed: failed.filter(item => notConfirmed(item) || item.code === "SOURCE_KEPT").length, cancelled: list.filter(item => item?.state === "cancelled").length,
    first: first ? { name: String(first.path || first.source || "").split("/").pop().slice(0, 255), code: String(first.code || first.state || "") } : null
  };
}

/** The outcome a finished task carries (its result list may be shortened), or the one its results show. */
export const taskOutcome = task => task?.metadata?.outcome || fileOutcome(task?.metadata?.results);

/** One line for a finished group ("kind" is copy, move, delete, extract or compress). */
export function fileOutcomeText(t, kind, { total, done, failed, first, uploading = 0 }) {
  if (kind === "compress") return failed ? `${t("The archive was not created.")} ${t("The reason: {reason}.", { reason: fileReason(t, first?.code) })}` : done < total ? t("Cancelled") : t("The archive was created.");
  if (kind === "extract") return extractText(t, { total, done, failed, first });
  const counts = { done, total };
  if (failed) {
    const said = kind === "move" ? t("{done} of {total} items were moved.", counts) : kind === "delete" ? t("{done} of {total} items were deleted.", counts) : t("{done} of {total} items were copied.", counts);
    return `${said} ${t("\"{name}\": {reason}.", { name: first?.name || "", reason: fileReason(t, first?.code) })}`;
  }
  if (done < total) return kind === "move" ? t("Cancelled. {done} of {total} items were moved.", counts) : kind === "delete" ? t("Cancelled. {done} of {total} items were deleted.", counts) : t("Cancelled. {done} of {total} items were copied.", counts);
  if (uploading) return t("Copied, still uploading");
  return kind === "move" ? t("Items moved: {total}", counts) : kind === "delete" ? t("Items deleted: {total}", counts) : t("Items copied: {total}", counts);
}

function extractText(t, { total, done, failed, first }) {
  const counts = { done, total };
  if (failed) return `${t("{done} of {total} items were extracted.", counts)} ${t("\"{name}\": {reason}.", { name: first?.name || "", reason: fileReason(t, first?.code) })}`;
  return done < total ? t("Cancelled. {done} of {total} items were extracted.", counts) : t("Items extracted: {total}", counts);
}

/** One line for a running group. */
export function fileProgressText(t, kind, { count = 0, name = "", phase = "" } = {}) {
  if (phase === "checking") return t("Checking the copy");
  if (phase === "uploading") return t("Waiting for the upload; the original stays until then");
  if (count === 1 && name) return kind === "move" ? t("Moving \"{name}\"", { name }) : kind === "delete" ? t("Deleting \"{name}\"", { name }) : t("Copying \"{name}\"", { name });
  return kind === "move" ? t("Moving {count} items", { count }) : kind === "delete" ? t("Deleting {count} items", { count }) : t("Copying {count} items", { count });
}
