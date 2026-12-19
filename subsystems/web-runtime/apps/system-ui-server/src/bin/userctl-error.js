// Shared by os-cfg and its tests.
/** What happened to the data of a deleted account, from Root1's answer. */
export function removedDataText(data) {
  if (data === "erased") return "Their files, Boxes and app data are erased.";
  if (data === "erasing") return "Their data is still being erased; `os-cfg user kept` shows it until it is gone.";
  if (data === "kept") return "Their files, Boxes and app data are kept, root only. See `os-cfg user kept`.";
  return "";
}

/** The reason an appmage-userctl run failed: its own last stderr line, never an empty message. */
export function userctlErrorText(err) {
  const said = String(err?.stderr || '').split('\n').map(line => line.trim()).filter(Boolean);
  if (said.length) return said[said.length - 1];
  if (err?.status != null) return `appmage-userctl exited with status ${err.status}`;
  return String(err?.message || '').split('\n').map(line => line.trim()).filter(Boolean)[0] || 'appmage-userctl failed';
}
