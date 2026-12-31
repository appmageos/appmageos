import { t } from "./i18n.js";

// first-run spec §4: every installer failure reaches the page as a stable code
// (appmage-installerd -> appmage-installerctl -> InstallerService -> RPC error.code, or the
// progress file's `error` for a failed background installation). The page shows only the
// translated sentence for that code, with the next step; the daemon's own detail stays in the
// journal. A code without a sentence here gets the generic one, never the raw message.
const restart = () => t("Something went wrong in the installer. Restart the computer from the USB stick and try again.");
const changed = () => t("Something changed since you reviewed the installation. Go back, choose the drive again and review it.");
const account = () => t("Some account details are not valid. Go back to Your Account and check them.");
const accountOnDisk = () => t("This drive already holds an account from an earlier installation. Choose another username, or reinstall with Reset everything.");
const windowsDisk = system => t("Nothing was changed, because {system} marked its disk for a check or wasn't shut down cleanly. Start {system}, let it check the disk, then hold Shift while you choose Shut down and start AppMageOS again.", { system });
const moreSpace = () => t("There isn't enough space for AppMageOS and your files. Give AppMageOS more space or choose a larger drive.");
const locale = () => t("The language, keyboard or time zone you chose is not available. Go back and choose another one.");

const SENTENCES = {
  INSTALLED_SYSTEM: () => t("AppMageOS is already installed on this computer. To reinstall, start the computer from the AppMageOS USB stick."),
  MACHINE_POLICY: () => t("The installer is turned off on this computer. Ask the person who manages it."),
  PROFILE_INCOMPLETE: account, PROFILE_INVALID: account, NAME_INVALID: account,
  USERNAME_INVALID: account, COMPUTER_NAME_INVALID: account,
  USERNAME_RESERVED: () => t("The username appmage is used by the live session. Choose another username."),
  LOCALE_INVALID: locale, TIMEZONE_INVALID: locale,
  PASSWORD_MISSING: () => t("Choose a password with at least 10 characters."),
  PASSWORD_TOO_SHORT: () => t("Choose a password with at least 10 characters."),
  TARGET_NOT_ELIGIBLE: () => t("This drive can't be used for AppMageOS. Choose another drive."),
  // The live system's root is on the chosen drive (a stick that started an installed root, §6 of
  // image-size-and-partition-layout.md); the refusal stays, the sentence says why.
  INSTALLER_RUNNING_FROM_TARGET: () => t("AppMageOS is running from this drive, so it can't be installed on it. Restart the computer from the AppMageOS USB stick, or choose another drive."),
  TARGET_TOO_SMALL: () => t("This drive is too small for AppMageOS. Choose a drive of at least 40 GB."),
  SPACE_TOO_SMALL: moreSpace,
  SHRINK_TOO_FAR: () => t("That would leave too little space for the other system. Give AppMageOS less space."),
  TARGET_CHANGED: changed, STRATEGY_INVALID: changed, PLAN_EXPIRED: changed,
  NO_EFI_PARTITION: () => t("AppMageOS can be installed next to another system only when that system starts in UEFI mode. Choose another option or drive."),
  NO_EXISTING_INSTALL: () => t("No earlier AppMageOS installation was found on this drive. Choose another option."),
  SHRINK_UNSUPPORTED: () => t("The other system's partition can't be made smaller. Choose another option or drive."),
  SHRINK_FILESYSTEM_DAMAGED: system => t("Nothing was changed, because the files of {system} have errors on this drive. Start {system}, let it check and repair its disk, shut it down, then start AppMageOS again.", { system }),
  WINDOWS_NEEDS_REPAIR: windowsDisk,
  OTHER_SYSTEM_HIBERNATED: (_system, note) => note?.state === "found"
    ? t("Nothing was changed, because {system} is hibernated; its memory is saved on {partition}. Start it, choose Shut down, then start AppMageOS again.", { system: note.system || t("another system"), partition: note.partition })
    : t("Another system on this computer is hibernated, so nothing was changed. Start it, choose Shut down, then start AppMageOS again."),
  HIBERNATED_SYSTEM_NOT_CONFIRMED: () => t("This computer holds a note of a hibernated system that is on none of the connected drives. Go back to How to install, select Refresh, and confirm that this system is gone."),
  HIBERNATED_SYSTEM_HIDDEN: () => t("This computer holds a note of a hibernated system, and it may be inside an encrypted partition or an LVM volume, so nothing was changed. Start that system, choose Shut down, then start AppMageOS again. If the encrypted drive only holds files, disconnect it and select Refresh."),
  HIBERNATION_NOTE_UNREADABLE: () => t("This computer holds a note of a hibernated system that the installer can't read, so nothing was changed. Start each other system on this computer once, choose Shut down, then start AppMageOS again."),
  DRIVE_CHECK_TOO_SLOW: () => t("Checking the drive took too long, so nothing was changed. The drive may be slow or failing. Select Check again, or choose another drive."),
  OTHER_SYSTEM_NOT_CLOSED: system => t("Nothing was changed, because {system} wasn't shut down cleanly, for example after a crash or a power cut. Start {system} once, choose Shut down, then start AppMageOS again.", { system }),
  OTHER_SYSTEM_NOT_CHECKED: () => t("The installer couldn't check whether the other system on this drive is shut down, so nothing was changed. Choose another drive."),
  OTHER_SYSTEM_NOT_CONFIRMED: () => t("A system on this drive is encrypted. Go back to How to install and confirm that you shut it down completely."),
  DRIVE_DYNAMIC: () => t("Windows manages this drive as a dynamic disk or storage pool, so its partitions can't be changed safely. Choose another drive."),
  EFI_PARTITION_NOT_CHECKED: system => t("Nothing was changed, because the EFI partition on this drive wasn't closed cleanly or has errors. Start {system} once and shut it down normally. In Linux that partition may also need a check with fsck.vfat; the Installer's guide says how.", { system }),
  WINDOWS_HIBERNATED: () => t("Windows isn't fully shut down, so nothing was changed. Start Windows, hold Shift while you choose Shut down, then start AppMageOS again."),
  PARTITION_TABLE_DAMAGED: () => t("This drive's partition table has errors, so nothing was changed. Repair it with a disk tool or choose another drive."),
  // Choosing partitions yourself (installer-manual-partitioning.md).
  TABLE_NOT_SUPPORTED: () => t("This drive has no partition table AppMageOS can change (GPT). Choose Erase drive and install, or another drive."),
  DRIVE_READ_ONLY: () => t("This drive is read-only, so nothing can be written to it."),
  DRIVE_MOUNTED: () => t("Something on this drive is open right now. Close it or remove the drive in the Files app, then select Refresh."),
  DRIVE_SWAP_IN_USE: () => t("This drive holds swap space that is in use right now, so its partitions can't be changed. Restart from the USB stick and try again."),
  DRIVE_IN_RAID: () => t("This drive is part of a RAID array, so its partitions can't be changed one by one. Choose another drive."),
  DRIVE_VOLUME_OPEN: () => t("An encrypted partition or an LVM volume on this drive is open. Close it, then select Refresh."),
  SPACE_IN_PIECES: () => t("There is enough space, but in pieces that are too small. AppMageOS needs two pieces of 10.7 GB and one of 16.1 GB. Use partitions that lie next to each other."),
  KEPT_APPMAGEOS: () => t("Partitions of an earlier AppMageOS can't be kept, because this computer couldn't tell the two apart when it starts. Use them for AppMageOS, or go back and choose to reinstall and keep your files."),
  KEPT_STARTUP_PARTITION: () => t("Another system's separate start-up or data partition can't be kept, because AppMageOS would be mixed up with it when the computer starts. Use it for AppMageOS, or choose another drive."),
  EFI_PARTITION_FULL: () => t("The EFI partition on this drive has no room for AppMageOS's start-up files. Make room in it with the other system, or choose another drive."),
  EFI_LOADER_TAKEN: () => t("The other system starts with the same start-up program as AppMageOS, and installing would replace it. Choose another drive."),
  TOO_MANY_PARTITIONS: () => t("This drive already has as many partitions as its table can hold. Use more of them for AppMageOS."),
  SOURCE_NOT_READY: () => t("This USB stick can't be used to install AppMageOS. Write the AppMageOS image to the stick again and try again."),
  CHECK_STOPPED: () => t("The check of this drive was stopped because the drives were needed for something else. Select Check again."),
  INSTALL_RUNNING: () => t("An installation is already running. Wait for it to finish."),
  ACCOUNT_EXISTS: accountOnDisk, ACCOUNT_LEFTOVERS: accountOnDisk, ACCOUNT_OTHER_VERSION: accountOnDisk,
  ACCOUNT_PASSWORD_MISMATCH: () => t("This drive already has a partly set-up account. Go back and enter the password you chose earlier, or start over."),
  // Keeping the files keeps the account on the drive; its own password opens it.
  ACCOUNT_PASSWORD_WRONG: () => t("That is not the password of the account on this drive. Go back to Your account and enter the password you use to sign in to it."),
  KEPT_ACCOUNT_NOT_FOUND: () => t("The drive has no account with this username. Go back to Your account and enter the username you sign in with."),
  KEPT_ACCOUNT_DAMAGED: () => t("The account on this drive can't be kept as it is, so nothing was changed. Copy your files to another drive, then reinstall with Reset everything."),
  KEPT_ACCOUNT_UNCHECKED: () => t("The account on this drive could not be checked, so nothing was changed. Restart the computer from the USB stick and try again."),
  // Saving the recovery key to a USB drive.
  KEY_DRIVE_UNWRITABLE: () => t("The key could not be saved to that drive. Check that it isn't locked or full, or use another drive."),
  KEY_DRIVE_VERIFY_FAILED: () => t("The key on that drive could not be read back, so the file was removed. Try another drive."),
  KEY_DRIVE_GONE: () => t("That drive is no longer connected. Select Refresh and choose a drive again."),
  NO_RECOVERY_KEY: changed,
  // A plan carrying the live session's AppMage Account sign-in runs only for that session.
  ACCOUNT_OWNER_MISMATCH: () => t("Only the session that signed in to the AppMage Account can install with it. Go back to Your Account and untick Keep me signed in, or install from that session."),
  ACCOUNT_CREATE_FAILED: () => t("Your account couldn't be made on the drive, and nothing of it was left behind. Try the installation again."),
  // Installer step "What comes with you": the files saved while trying are over the 8 GB limit.
  CARRY_TOO_LARGE: () => t("The files you saved while trying are too big to take along. Go back to What comes with you and leave them out, or copy them to a USB drive first."),
  // disk-encryption-and-home-storage.md §8: the drive's encryption and its recovery key.
  ENCRYPTION_SETUP_FAILED: () => t("Encryption could not be set up on this drive. Nothing was installed. Try again, or go back and turn off encryption."),
  RECOVERY_KEY_REQUIRED: () => t("This drive is encrypted. Enter its recovery key to keep your files."),
  RECOVERY_KEY_INVALID: () => t("That isn't a recovery key."),
  RECOVERY_KEY_WRONG: () => t("That recovery key doesn't open this drive."),
  PORTABLE_UNAVAILABLE: () => t("This USB stick can't keep your files and settings. Install AppMageOS on a drive instead."),
  PORTABLE_DRIVE_TOO_SMALL: () => t("This USB stick is too small to keep using AppMageOS on it. Use a stick of 64 GB or more."),
  PORTABLE_STORAGE_FAILED: () => t("The storage on this USB stick could not be prepared. Restart from the stick and try again, or use another stick."),
  INSTALL_FAILED: () => t("The installation did not finish. Restart the computer and try the installation again."),
  INSTALLER_LOST: () => t("Lost contact with the installer before it finished. The installation may not be complete. Restart the computer and try again."),
  // An opened encrypted container or LVM volume on the drive would not close.
  DISK_BUSY: () => t("Something on this drive is still in use, so nothing was changed. Restart from the USB stick and try again."),
  HOME_ALREADY_OPEN: restart, SHRINK_PARTITION_IN_USE: restart, NOT_AUTHORIZED: restart,
  INSTALLER_TIMEOUT: restart, INSTALLER_UNREACHABLE: restart, INSTALLER_FAILED: restart,
  INSTALLER_BAD_REPLY: restart, INSTALLER_BAD_REQUEST: restart
};

/** The translated sentence, with the next step, for an installer error code. */
export function installerErrorSentence(code, { disk, note } = {}) {
  return (Object.hasOwn(SENTENCES, String(code)) ? SENTENCES[code] : restart)(systemMeant(code, disk), note);
}

/** Refusals about the state of another system: the person changes that state and asks again. */
export const OTHER_SYSTEM_CODES = Object.freeze(["WINDOWS_HIBERNATED", "WINDOWS_NEEDS_REPAIR", "OTHER_SYSTEM_HIBERNATED", "OTHER_SYSTEM_NOT_CLOSED",
  "OTHER_SYSTEM_NOT_CHECKED", "SHRINK_FILESYSTEM_DAMAGED", "EFI_PARTITION_NOT_CHECKED", "DRIVE_MOUNTED", "DRIVE_VOLUME_OPEN",
  "HIBERNATED_SYSTEM_HIDDEN", "HIBERNATION_NOTE_UNREADABLE", "DRIVE_CHECK_TOO_SLOW"]);

/** The system on DISK the refusal is about, by name; never a guess when there are several. */
function systemMeant(code, disk) {
  const names = [...new Set((disk?.detectedOperatingSystems || []).filter(os => os.name && os.name !== "AppMageOS")
    .filter(os => {
      const windows = String((disk.children || []).find(child => child.path === os.partition)?.fstype || "").toLowerCase() === "ntfs";
      return code === "WINDOWS_NEEDS_REPAIR" ? windows : code === "OTHER_SYSTEM_NOT_CLOSED" ? !windows : true;
    }).map(os => os.name))];
  if (names.length === 1) return names[0];
  return code === "WINDOWS_NEEDS_REPAIR" ? "Windows" : t("the other system");
}

/** The sentence for a thrown error (its `code`); the error's own message is never shown. */
export function installerErrorMessage(error, about) {
  return installerErrorSentence(error?.code, about);
}

// "Keep using this USB drive" is not an installation: the same codes in its own words.
const PORTABLE_SENTENCES = {
  ACCOUNT_CREATE_FAILED: () => t("Your account couldn't be made on this USB drive, so it wasn't set up. Restart from the drive and try again. If it happens again, use a larger drive."),
  INSTALL_FAILED: () => t("Setting up this USB drive didn't finish. Restart from the drive and try again."),
  INSTALLER_LOST: () => t("Lost contact with the installer before this USB drive was set up, so it may not be ready. Restart from the drive and try again."),
};

/** The sentence for a failed "Keep using this USB drive"; the error's own message is never shown. */
export function portableErrorMessage(error) {
  const code = String(error?.code);
  return Object.hasOwn(PORTABLE_SENTENCES, code) ? PORTABLE_SENTENCES[code]() : installerErrorSentence(code);
}

export const INSTALLER_ERROR_CODES = Object.freeze(Object.keys(SENTENCES));
