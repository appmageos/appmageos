// Paths of files dropped onto an app (the Assistant's composer, Chat's, a Studio video). The app runs on this machine,
// so a dropped file is referenced by its path -- never uploaded or copied. WebKitGTK's File
// objects carry no path (File.path is Electron-only), so the path comes from the drag data
// our own Files app and desktop set: an exact JSON list first, then file:// URIs.

function fromUri(uri) {
  const trimmed = String(uri || "").trim();
  if (!trimmed.startsWith("file://") || trimmed.startsWith("#")) return null;
  let path = trimmed.slice("file://".length);
  if (path.startsWith("localhost/")) path = path.slice("localhost".length);
  try { path = decodeURIComponent(path); } catch { /* keep as given (unencoded) */ }
  return path.startsWith("/") ? path : null;
}

/** @param {DataTransfer} dataTransfer @returns {string[]} absolute paths, de-duplicated */
export function droppedFilePaths(dataTransfer) {
  const get = (type) => { try { return dataTransfer?.getData?.(type) || ""; } catch { return ""; } };
  const paths = [];
  const list = get("application/x-appmage-file-list");
  if (list) {
    try { for (const p of JSON.parse(list)) if (typeof p === "string" && p.startsWith("/")) paths.push(p); } catch { /* fall through */ }
  }
  const desktopItem = get("application/x-appmage-desktop-item");
  if (!paths.length && desktopItem.startsWith("/")) paths.push(desktopItem);
  if (!paths.length) {
    for (const line of get("text/uri-list").split(/\r?\n/u)) {
      const path = fromUri(line);
      if (path) paths.push(path);
    }
  }
  return [...new Set(paths)];
}
