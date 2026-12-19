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
const otherSystemDisk = () => t("The other system's disk needs a check before it can be resized. Start that system, let it check its disk, shut it down fully, then try again.");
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
  SHRINK_FILESYSTEM_DAMAGED: otherSystemDisk, WINDOWS_NEEDS_REPAIR: otherSystemDisk,
  PARTITION_TABLE_DAMAGED: () => t("This drive's partition table has errors, so nothing was changed. Repair it with a disk tool or choose another drive."),
  SOURCE_NOT_READY: () => t("This USB stick can't be used to install AppMageOS. Write the AppMageOS image to the stick again and try again."),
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
export function installerErrorSentence(code) {
  return (Object.hasOwn(SENTENCES, String(code)) ? SENTENCES[code] : restart)();
}

/** The sentence for a thrown error (its `code`); the error's own message is never shown. */
export function installerErrorMessage(error) {
  return installerErrorSentence(error?.code);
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
