// What a USB stick, card or external disk is doing, and why something with it did not work, in the person's language. One place
// for the Files window, Settings and the session server's notifications (serverText has the same signature as t).
export function mediaReason(t, { code, programs = [], otherAccounts = false } = {}) {
  switch (code) {
    case "BUSY": return programs.length ? t("It is still being used by: {programs}. Close them, then eject again.", { programs: programs.join(", ") })
      : otherAccounts ? t("Something outside your account is still using it. Try again in a moment.") : t("Something is still using it. Close its open files, then eject again.");
    case "COPYING": return t("Files are still being copied to or from it. Wait for the copy, or cancel it.");
    case "WORKING": return t("The disk is still busy with the last request.");
    case "OTHER_ACCOUNT": return t("Another account that is signed in is using it.");
    case "ENCRYPTED": return t("It is encrypted, and AppMageOS cannot open encrypted disks yet.");
    case "UNSUPPORTED": return t("AppMageOS cannot read the way it was formatted.");
    case "NO_FILE_SYSTEM": return t("It is not formatted yet, or cannot be read.");
    case "DAMAGED": return t("It could not be opened. Check it for errors on the computer it was last used with.");
    case "WRITE_FAILED": return t("The last data could not be written to it. Keep it plugged in, and copy the files again to another disk.");
    case "GONE": return t("It is no longer plugged in.");
    case "NOT_REMOVABLE": case "IN_USE_BY_SYSTEM": return t("This computer itself uses this disk.");
    case "LOCKED": return t("The screen is locked. Unlock it, then open the disk.");
    case "NOT_ALLOWED": return t("It was not opened, because you did not allow it.");
    case "NOT_ASKED": return t("It was not opened, because the question could not be shown on the screen.");
    case "NOT_HERE": return t("Only someone using this computer's own screen can do this.");
    default: return t("It did not work. Try again, or plug the disk in again.");
  }
}

/** The short line beside a disk's name; empty when there is nothing to say. */
export function mediaStateText(t, disk) {
  if (disk?.state === "writing") return t("Writing the last data. Do not remove it yet.");
  if (disk?.state === "ejected") return t("You can remove it now");
  if (disk?.state === "opening") return t("Opening");
  return "";
}

export const mediaName = (t, item) => item?.name || t("USB disk");
