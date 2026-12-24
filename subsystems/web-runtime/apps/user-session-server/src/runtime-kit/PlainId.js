import path from "node:path";

const PLAIN_ID = /^(?!\.)[A-Za-z0-9._:@+=~-]{1,200}$/u;

/** Whether ID can be the name of a file or folder as it stands: never another folder, a hidden file or "..". */
export const isPlainId = (id) => typeof id === "string" && PLAIN_ID.test(id);

/**
 * The path of what is kept under ID in DIRECTORY. An id comes from a page, a phone, an account or the portal, so
 * wherever one becomes a path it goes through here: an id that is not a plain name throws INVALID_ID.
 */
export function idPath(directory, id, suffix = "") {
  if (!isPlainId(id)) throw Object.assign(new Error("This id is not valid."), { code: "INVALID_ID" });
  return path.join(directory, `${id}${suffix}`);
}
