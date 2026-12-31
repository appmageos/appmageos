// What a drag of files means: where the files are, and whether a drop moves or copies them.

const text = (path) => String(path || "");
/** The plugged-in, network or cloud disk a path is on ("" for the computer's own). `mounts`: more folders where a disk is. */
export function diskOf(path, mounts = []) {
  const known = mounts.filter(mount => mount && (path === mount || text(path).startsWith(`${mount}/`))).sort((a, b) => b.length - a.length)[0];
  return known || text(path).match(/^\/(?:run\/media\/[^/]+\/[^/]+|media\/[^/]+|mnt)\/[^/]+/u)?.[0] || "";
}

/** Ctrl copies and Shift moves; without a key a drop moves on the same disk and copies to another one. */
export function dropMode({ sources, target, mounts = [], ctrlKey = false, shiftKey = false }) {
  if (ctrlKey) return "copy";
  if (shiftKey) return "move";
  const disk = diskOf(target, mounts);
  return sources.every(source => diskOf(source, mounts) === disk) ? "move" : "copy";
}

export const toUriList = (paths) => paths.map(path => `file://${path.split("/").map(encodeURIComponent).join("/")}`).join("\r\n");

/** Makes an element (a folder in the list, a place in the sidebar) take dropped files for its folder. `browser()` handles them. */
export function acceptDrops(element, folder, browser) {
  element.addEventListener("dragover", (event) => { browser()?.handleDragOver(event, folder); if (event.defaultPrevented) element.classList.add("ofm-drop-target"); });
  element.addEventListener("dragleave", () => element.classList.remove("ofm-drop-target"));
  element.addEventListener("drop", (event) => { element.classList.remove("ofm-drop-target"); void browser()?.handleDrop(event, folder); });
}
