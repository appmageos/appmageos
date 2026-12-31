// Which images on this computer are AppMageOS itself, as a container. Only a container made from one of them is started by
// our own first program and may start containers of its own (IncusProvider.createInstance).
//
// What an image says about itself proves nothing: anyone can write "os: AppMageOS" into the image they make. An image is ours
// when root's record names the fingerprint that Incus has for it. Only Root1 writes the record (appmage_dbus_server/own_images.py),
// from a description that our release key signed, and Incus computes the fingerprint from the image's content.
import { lstat, open } from "node:fs/promises";
import path from "node:path";

export const OWN_IMAGES_FILE = "/var/lib/appmage/own-container-images.json";
const FINGERPRINT = /^[0-9a-f]{64}$/u;

/** The recorded fingerprints; none when anybody but root could have written the file. */
async function recorded({ file = OWN_IMAGES_FILE, owner = 0 } = {}) {
  const onlyOwner = (stat) => stat.uid === owner && (stat.mode & 0o022) === 0;
  try {
    const folder = await lstat(path.dirname(file));
    if (!folder.isDirectory() || !onlyOwner(folder)) return [];
    const opened = await open(file, "r");
    try {
      const stat = await opened.stat();
      if (!stat.isFile() || !onlyOwner(stat)) return [];
      const { images } = JSON.parse(await opened.readFile("utf8"));
      return Array.isArray(images) ? images.filter((image) => FINGERPRINT.test(image?.fingerprint)) : [];
    } finally { await opened.close(); }
  } catch { return []; }
}

/** Whether FINGERPRINT is on the record now. A container keeps the fingerprint of its image (`volatile.base_image`) when the image is gone. */
export async function isRecordedImage(fingerprint, place) {
  return FINGERPRINT.test(fingerprint) && (await recorded(place)).some((one) => one.fingerprint === fingerprint);
}

/** Whether IMAGE, as Incus describes it, is a container image of AppMageOS that this computer checked itself. */
export async function isOwnContainerImage(image, place) {
  if (image?.type !== "container" || image.properties?.os !== "AppMageOS") return false;
  return isRecordedImage(image.fingerprint, place);
}
