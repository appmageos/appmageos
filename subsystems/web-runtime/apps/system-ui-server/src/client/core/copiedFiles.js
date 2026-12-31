// Copied and cut files, for Files, the desktop and every other program: they are on the system clipboard, with the mark that
// says which of the two it was. What this module remembers is only for drawing (cut files are pale, Paste is grey), which
// cannot wait for an answer; before anything is pasted the clipboard itself is read.
const KEY = "appmage.files.clipboard";
const MENU_WAIT_MS = 400;
let writing = Promise.resolve();

const remember = (paths, move) => (paths?.length ? localStorage.setItem(KEY, JSON.stringify({ mode: move ? "cut" : "copy", paths })) : localStorage.removeItem(KEY));

/** The files last seen on the clipboard: { paths, move }, or null. */
export function seenFiles() {
  try {
    const clip = JSON.parse(localStorage.getItem(KEY) || "null");
    const paths = (Array.isArray(clip?.paths) ? clip.paths : []).filter((item) => typeof item === "string" && item.startsWith("/"));
    return paths.length ? { paths, move: clip.mode === "cut" } : null;
  } catch { return null; }
}

/** Puts PATHS on the clipboard; CUT: they move when they are pasted. Fails when the clipboard did not take them. */
export function copyFiles(rpc, paths, cut = false) {
  remember(paths, cut);
  const mine = localStorage.getItem(KEY);
  const run = writing.then(async () => {
    try {
      const wrote = await rpc("ClipboardRpc.write", { filePaths: paths, cut });
      if (wrote?.ok !== true) throw Object.assign(new Error("The clipboard did not take the files"), { code: wrote?.code || "CLIPBOARD_WRITE_FAILED" });
    } catch (error) {
      if (localStorage.getItem(KEY) === mine) localStorage.removeItem(KEY);
      throw error;
    }
  });
  writing = run.catch(() => {});
  return run;
}

/** The files on the clipboard now, wherever they were copied: { paths, move }, or null. Cut files that are being moved are not pasted twice. */
export async function copiedFiles(rpc) {
  await writing;
  const held = await rpc("ClipboardRpc.read", { filesOnly: true });
  if (held?.ok !== true) throw Object.assign(new Error("The clipboard could not be read"), { code: held?.code || "CLIPBOARD_READ_FAILED" });
  remember(held.moving ? null : held.paths, held.cut === true);
  return seenFiles();
}

/** For a menu, which does not wait long: what is there, or what was last seen. */
export function filesForMenu(rpc) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(seenFiles()), MENU_WAIT_MS); });
  return Promise.race([copiedFiles(rpc).catch(() => seenFiles()), late]).finally(() => clearTimeout(timer));
}
