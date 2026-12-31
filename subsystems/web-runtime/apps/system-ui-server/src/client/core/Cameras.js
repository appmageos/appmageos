/**
 * Which of WebKit's video inputs are cameras, what they are called, and which one to open. Used by Camera and by
 * Screenshot's camera picture.
 *
 * WebKit lists every PipeWire Video/Source node as a camera, including a running screen cast (xdg-desktop-portal-wlr,
 * which the remote-desktop service keeps open). Those are not cameras: never open one by default or offer it.
 * The MageLink phone camera is a real Video/Source camera node and stays listed.
 */
// On a test laptop the screen-cast node has no description and WebKit labels it "unknown" (a real camera node always has one).
const SCREEN_SOURCE = /xdg-desktop-portal|screen ?cast|screen ?shar|monitor of|appmage-streamd|^unknown$/iu;
export function isCameraInput(device) {
  return device?.kind === "videoinput" && !SCREEN_SOURCE.test(String(device.label || ""));
}

/** A face-unlock camera: it sees in infrared, and often sends nothing until its own program asks. */
const INFRARED = /\b(?:ir|infra-?red)\b/iu;
export const isInfrared = device => INFRARED.test(String(device?.label || ""));

/** WebKit prefixes the system default device's label with "default: ". */
export function cameraLabel(device) { return String(device?.label || "").replace(/^default:\s*/u, "").slice(0, 128); }

/** The camera of this NAME when it is connected, else the first one that isn't an infrared camera, else null. */
export function cameraNamed(devices, name = "") {
  const cameras = devices.filter(device => isCameraInput(device) && device.deviceId);
  return (name && cameras.find(device => cameraLabel(device) === name)) || cameras.find(device => !isInfrared(device)) || cameras[0] || null;
}
