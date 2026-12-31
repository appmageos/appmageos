/**
 * What a person reads when work on a Box failed: the notification and the task card show it. Boxes run programs and count
 * bytes; their words, paths and numbers go to the log, and the reason becomes one sentence that is in the dictionaries.
 */
const BY_CODE = {
  BOX_RAM_BUSY: "There isn't enough free memory for this Box now. Close other apps, then try again.",
  BOX_RAM_LIMIT: "This Box needs more memory than your session may use.",
  BOX_MIN_RAM: "This computer has too little memory for this kind of Box.",
  BOX_DISK_FULL: "There isn't enough free space on the disk for this Box. Free some space, then try again.",
  BOX_CAPACITY_UNKNOWN: "It could not be found out whether there is enough memory and space for this Box, so nothing was changed. Try again in a moment.",
  BOX_PREREQUISITE: "This computer doesn't have what this kind of Box needs.",
  BOX_FOLDER_CHANGED: "A shared folder of this Box was replaced by another one. Remove it from the Box's shared folders, apply, then add it again."
};
export const BOX_FAILED = "This Box could not be changed. Try again, or open Machines to see its state.";

/** One sentence for ERROR. Our own sentences stay; anything a program said, or that isn't a sentence, is replaced. */
export function boxRefusal(error) {
  if (Object.hasOwn(BY_CODE, error?.code || "")) return BY_CODE[error.code];
  const text = String(error?.message || "");
  const fromProgram = error?.stderr !== undefined || error?.cmd !== undefined || error?.syscall !== undefined;
  return !text || fromProgram || /\n|^Command failed|\/run\/|\/usr\/|\/var\//u.test(text) ? BOX_FAILED : text;
}

export const BOX_REFUSALS = [...Object.values(BY_CODE), BOX_FAILED];
