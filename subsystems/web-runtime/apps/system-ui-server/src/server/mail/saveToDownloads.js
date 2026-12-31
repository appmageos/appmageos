import { constants } from "node:fs";
import { copyFile, mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readUserDirectories } from "../helpers/user-dirs.js";

/** A plain file name (Mail usage.md S5): no folders, no control or direction characters, no leading dot. */
export function plainFileName(name) {
  const base = String(name || "").split(/[\\/]/u).pop().replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/^[.\s]+/u, "").trim();
  if (!base) return "attachment";
  const ext = path.extname(base).slice(0, 20);
  let stem = base.slice(0, base.length - path.extname(base).length);
  while (Buffer.byteLength(stem + ext) > 200) stem = stem.slice(0, -1);
  return stem.toWellFormed() + ext;
}

/** Copies a stored file, or writes these bytes, into the person's Downloads folder. A file that is there already is never replaced. */
export async function saveToDownloads(source, filename, home = os.homedir()) {
  const { downloads } = await readUserDirectories(home);
  await mkdir(downloads, { recursive: true });
  const name = plainFileName(filename), ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i += 1) {
    const free = i ? `${stem} (${i})${ext}` : name, target = path.join(downloads, free);
    try { if (Buffer.isBuffer(source)) await writeFile(target, source, { flag: "wx" }); else await copyFile(source, target, constants.COPYFILE_EXCL); return { path: target, name: free }; } catch (error) {
      if (error?.code === "EEXIST") continue;
      await unlink(target).catch(() => {}); // a part of it, when the disk is full
      throw error;
    }
  }
  throw new Error("No free name in the Downloads folder");
}
