// Paths as the Assistant writes them.

// A path is a name, not shell text: a model that writes "2026-11-02\ Tealbrook\ Fibre.pdf" means the spaces (s07 on the
// default VM 2026-12-11: every read of an invoice failed with ENOENT and the Assistant said it could not open them).
// A backslash before a space or a shell character is dropped; one elsewhere stays.
export function unescapeShellPath(inputPath) {
  return String(inputPath ?? "").replace(/\\([ '"()&;\[\]{}$!#*?<>|`,])/gu, "$1");
}
