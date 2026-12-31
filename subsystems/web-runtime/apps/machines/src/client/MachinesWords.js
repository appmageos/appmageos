/**
 * What a person reads about work in the background and about something that didn't work. The services answer the Assistant and
 * os-cfg with exact English words, ids and codes; a person gets one plain sentence, translated.
 */

/** Background work by its operation type. */
const WORK = {
  "component.create": "Making a machine",
  "component.start": "Starting a machine",
  "component.stop": "Stopping a machine",
  "component.restart": "Restarting a machine",
  "component.closePorts": "Keeping a machine's ports to this computer",
  "component.delete": "Deleting a machine",
  "component.hardware": "Changing a machine's hardware",
  "component.insert-iso": "Inserting an installer disc",
  "component.share-folder": "Sharing a folder with a machine",
  "component.connect-usb": "Connecting a USB device to a machine",
  "component.remove-device": "Disconnecting a device from a machine",
  "workload.start": "Starting a workload",
  "workload.stop": "Stopping a workload",
  "workload.restart": "Restarting a workload",
  "workload.delete": "Deleting a workload",
  "blueprint.apply": "Making the machines of a blueprint",
  "environment.delete": "Deleting an environment",
  "image.delete": "Deleting an image",
  "storage.grow": "Making the storage larger"
};

export function operationWords(operation, t) {
  if (operation.type === "image.pull" && operation.metadata?.reference) return t("Downloading the image {name}", { name: operation.metadata.reference });
  return t(WORK[operation.type] || "In progress");
}

/** Refusals whose message is itself a sentence for a person, and in the dictionaries. */
const SAID = new Set(["NOT_AN_ISO", "NOT_READABLE", "NOT_SUPPORTED", "GUEST_PATH", "FOLDER_NOT_YOURS", "USB_CONNECTED", "USB_IN_USE", "USB_UNKNOWN", "FOLDER_GONE", "DEVICE_NOT_FOUND", "STOP_FIRST",
  "ENGINE_REFUSED", "NO_OWN_DISK", "DISK_SIZE", "DISK_UNLIMITED", "DISK_SMALLER", "ENVIRONMENT_LIMIT", "NOT_AVAILABLE_HERE", "NO_SPACE", "ISO_REQUIRED", "IMAGE_REQUIRED", "IMAGE_NOT_FOUND", "IMAGE_IN_USE", "IMAGES_READ_FAILED", "NO_LOG",
  "INVALID_SIZE", "STORAGE_BUSY", "STORAGE_GROW_FAILED", "STORAGE_NOT_GROWABLE", "STORAGE_ONLY_GROWS", "STORAGE_TOO_LARGE", "NOT_CANCELLABLE",
  "VM_NO_PORTS", "APP_CONTAINER_ONLY", "USB_NOT_IN_APP_CONTAINER", "BLUEPRINT_NO_ACCESS"]);

/** Refusals whose message is for the Assistant and os-cfg: it holds ids, names of commands or an engine's own words. */
const PLAIN = {
  ALREADY_CREATING: "A machine with this name is still being made. Wait until it is done.",
  COMPONENT_BUSY: "This machine is still being made or changed. Wait until that is done.",
  DATA_LEFT: "The machine was deleted, but data it kept in its own volumes could not be deleted and still takes space. The guide of Machines says how to find it.",
  DEFAULT_ENVIRONMENT: "The Default environment can't be deleted.",
  ENVIRONMENT_NOT_EMPTY: "This environment still has workloads, machines or resources. Delete them first.",
  IMAGE_PULL_FAILED: "The image could not be downloaded. Check its name and your internet connection, then try again.",
  KEEP_DISK_FAILED: "The VM was not stopped, because its disk would have been deleted and that couldn't be changed. Nothing was deleted. Try again.",
  DISK_MISSING: "The disk of a machine can't be found, so nothing was started and nothing new was made in its place. Open the machine marked Disk missing to see what you can do.",
  INSTANCE_DAMAGED: "Files of this machine are missing on the disk, perhaps because the power went off, so it can't start. If it keeps data in volumes of its own, such as a database, that data is still there. Reset makes the machine new, but deletes that data too. The guide of Machines says how to save it first.",
  PORT_IN_USE: "Another machine or program already uses a port of this machine. Stop that one, then start this machine.",
  PORTS_KEPT: "The ports are still open to your network. Nothing in the machine was lost. Resume it if it is paused, then try again.",
  NO_ROOM_TO_KEEP: "There isn't enough free space to make this machine again with everything in it. It was not changed, and its ports are still open to your network. Free some space, then try again.",
  MADE_ELSEWHERE: "This container was made or changed outside Machines, so it was not touched. Its ports are still open to your network. Change them with the program it was made with.",
  PORTS_KEPT_STOPPED: "The ports are still open to your network. Nothing in the machine was lost, but it is stopped now. Start it before you try again.",
  TWO_COPIES: "There are two copies of this machine, and it isn't certain which one is newer. Neither was deleted, because each may hold something of yours. The guide of Machines says how to keep the right one.",
  THROWAWAY_STOP: "Stopping would delete a throwaway VM, so nothing was stopped. Open the VM and choose Stop there.",
  UNKNOWN_REMOTE: "The place this image should come from isn't known. Check the image's name.",
  OPERATION_PENDING: "This takes longer than usual and may still be going on. Look at it again in a while before you try again.",
  COMMAND_TIMEOUT: "This takes longer than usual and may still be going on. Look at it again in a while before you try again.",
  VERIFICATION_FAILED: "It could not be confirmed that this worked. Look at it before you try again.",
  COMMAND_BUSY: "Machines is still busy with something else. Try again in a moment.",
  TARGET_NOT_FOUND: "This isn't there any more.",
  TARGET_NOT_READY: "Machines is still loading. Try again in a moment.",
  STORAGE_READ_FAILED: "What Machines keeps about your machines could not be read. Try again."
};

/** Sentences that come without a code. */
const SENTENCES = new Set([
  "Use the Box controls for this component", "Use Box controls before changing this workload", "Delete Boxes before deleting their workload", "Stop this Box before changing access",
  "Stop the Box before package maintenance", "Remove installed apps before deleting this Box", "Box name already in use", "Use a lowercase Box name with letters, digits and hyphens",
  "Turn on sound for this Box first", "Stop Android before changing shared folders", "Choose separate, visible folders inside your home",
  "Android has files in its own folders. Move them into your home in Machines to share these folders.", "Blueprint component names must be unique", "A workload with Boxes can't be saved as a blueprint"
]);

/** One sentence for ERROR, or OTHERWISE when all there is are an engine's or a program's own words (they go to the log). */
export function refusalWords(error, t, otherwise = "This didn't work. Try again.") {
  if (SENTENCES.has(error?.message) || SAID.has(error?.code)) return t(error.message);
  return t(Object.hasOwn(PLAIN, error?.code || "") ? PLAIN[error.code] : otherwise);
}

/** Every text above, for the test that finds each one in the dictionaries. */
export const MACHINES_WORDS = [...new Set([...Object.values(WORK), ...Object.values(PLAIN), ...SENTENCES])];
