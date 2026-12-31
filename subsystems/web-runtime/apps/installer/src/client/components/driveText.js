// The words for the drive AppMageOS runs from. The installer's sentences say "this USB drive"; when it
// runs from something else (a virtual disk, an SD card), the same sentence without "USB" is shown.
// Which kind it is comes with the installer's status (systemDrive, from the capability service).
const PLAIN = Object.freeze({
  "Keep using this USB drive":
    "Keep using this drive",
  "This USB drive is already configured. Restart to sign in.":
    "This drive is already configured. Restart to sign in.",
  "Setting up this USB drive…":
    "Setting up this drive…",
  "The storage on this USB stick could not be prepared. Restart from the stick and try again, or use another stick.":
    "The storage on this drive could not be prepared. Restart and try again.",
  "This USB drive can't keep your files and settings. Write the AppMageOS image to it again to use this option.":
    "This drive can't keep your files and settings. Write the AppMageOS image to it again to use this option.",
  "This USB drive is read-only, so nothing can be saved on it.":
    "This drive is read-only, so nothing can be saved on it.",
  "This USB drive is too small to install on. Use one of at least 64 GB.":
    "This drive is too small to install on. Use one of at least 64 GB.",
  "This USB stick can't keep your files and settings. Install AppMageOS on a drive instead.":
    "This drive can't keep your files and settings. Install AppMageOS on another drive instead.",
  "This USB stick is too small to keep using AppMageOS on it. Use a stick of 64 GB or more.":
    "This drive is too small to keep using AppMageOS on it. Use a drive of 64 GB or more.",
  "Set up this USB drive":
    "Set up this drive",
  "Install on this computer, next to Windows or Linux, or keep using this USB drive.":
    "Install on this computer, next to Windows or Linux, or keep using this drive.",
  "You're running AppMageOS from this USB drive. Try it as long as you like, or install it on this computer.":
    "You're trying AppMageOS. Try it as long as you like, or install it on this computer.",
  "Your account, files, apps and settings will stay with this USB drive.":
    "Your account, files, apps and settings will stay on this drive.",
  "A new account on this USB drive":
    "A new account on this drive",
  "They stay in the trial account, which is turned off on this USB drive. Copy them to another drive first if you need them.":
    "They stay in the trial account, which is turned off on this drive. Copy them to another drive first if you need them.",
  "Keep AppMageOS on this USB drive?":
    "Keep AppMageOS on this drive?",
  "This USB drive will keep your files and settings, so you can take AppMageOS with you.":
    "This drive will keep your files and settings.",
  "This USB drive wasn't set up":
    "This drive wasn't set up",
  "Your account couldn't be made on this USB drive, so it wasn't set up. Restart from the drive and try again. If it happens again, use a larger drive.":
    "Your account couldn't be made on this drive, so it wasn't set up. Restart and try again. If it happens again, use a larger drive.",
  "Setting up this USB drive didn't finish. Restart from the drive and try again.":
    "Setting up this drive didn't finish. Restart and try again.",
  "Lost contact with the installer before this USB drive was set up, so it may not be ready. Restart from the drive and try again.":
    "Lost contact with the installer before this drive was set up, so it may not be ready. Restart and try again.",
  "A USB drive is not encrypted. Anyone who has the drive can read the files on it.":
    "This drive is not encrypted. Anyone who has the drive can read the files on it.",
  "Not encrypted (USB drive)":
    "Not encrypted",
  "This USB drive gets a new account for you, with your files in its free space; the trial account is turned off. Nothing else on this drive or on this computer's own drives is changed.":
    "This drive gets a new account for you, with your files in its free space; the trial account is turned off. Nothing else on this drive or on this computer's own drives is changed.",
  "Your files are kept in the drive's free space. A USB drive is not encrypted.":
    "Your files are kept in the drive's free space. The drive is not encrypted.",
  "Something went wrong in the installer. Restart the computer from the USB stick and try again.":
    "Something went wrong in the installer. Restart the computer from the same drive and try again.",
  "This drive holds swap space that is in use right now, so its partitions can't be changed. Restart from the USB stick and try again.":
    "This drive holds swap space that is in use right now, so its partitions can't be changed. Restart from the same drive and try again.",
  "This USB stick can't be used to install AppMageOS. Write the AppMageOS image to the stick again and try again.":
    "This drive can't be used to install AppMageOS. Write the AppMageOS image to it again and try again.",
  "The account on this drive could not be checked, so nothing was changed. Restart the computer from the USB stick and try again.":
    "The account on this drive could not be checked, so nothing was changed. Restart the computer from the same drive and try again.",
  "Something on this drive is still in use, so nothing was changed. Restart from the USB stick and try again.":
    "Something on this drive is still in use, so nothing was changed. Restart from the same drive and try again.",
  "Click Restart now. Remove the USB stick once the screen goes dark.":
    "Click Restart now. Remove the drive you started from once the screen goes dark.",
});

let kind = "usb";
/** "usb" | "card" | "virtual" | "internal"; anything unknown keeps the words for a USB drive. */
export function setSystemDrive(next) { kind = ["card", "virtual", "internal"].includes(next) ? next : "usb"; }

/** The translation key to use for `key` on this drive. */
export const driveText = (key) => (kind !== "usb" && Object.hasOwn(PLAIN, key) ? PLAIN[key] : key);

/** Every pair, for the test that the plain sentences are translated. */
export const drivePairs = () => Object.entries(PLAIN);
