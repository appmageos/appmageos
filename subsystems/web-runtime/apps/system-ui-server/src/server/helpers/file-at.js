import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** A file that is sent from its place on the disk: the name it arrives with, its size now, and `from` when it has another name here. */
export async function fileAt(given, sentAs = "", home = os.homedir()) {
  const place = path.resolve(home || os.homedir(), String(given).replace(/^~(?=\/|$)/u, home || os.homedir()));
  const info = await stat(place).catch(() => null), name = sentAs || path.basename(place);
  return { name, sizeBytes: info?.isFile() ? info.size : null, ...(name === path.basename(place) ? {} : { from: place }) };
}
