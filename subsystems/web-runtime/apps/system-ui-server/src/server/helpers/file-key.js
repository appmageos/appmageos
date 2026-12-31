import { createHash } from "node:crypto";

// A file name for an id. Two different ids never get the same name: an id of plain characters is its own
// name (so files written under it before are still found), any other id gets a name made from its hash.
// Taking characters out or replacing them is not enough: "a.b" and "ab", or two names in Tamil, would share a file.
const PLAIN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/u;

export function fileKey(id) {
  const text = String(id ?? "");
  return PLAIN.test(text) ? text : `~${createHash("sha256").update(text).digest("hex")}`;
}
