import path from "node:path";

/**
 * The place a person names. A relative path is in the person's home: "Documents/AppMageTest" was made at
 * /Documents/AppMageTest, the service's own working folder (2026-12-08 run 041554, g.files.mkdir2: ENOENT,
 * then the folder was made in the wrong place).
 */
export function ownPath(home, input) {
  if (!input) throw new Error("Path is required");
  return path.resolve(home, String(input).replace(/^~(?=$|\/)/u, home));
}
