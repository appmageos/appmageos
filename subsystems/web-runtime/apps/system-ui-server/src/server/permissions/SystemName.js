// Only the system speaks under the system's name. The title of an app's dialog, its permission questions and
// its notifications are the name in its install record, so a package or a program that calls itself "AppMageOS"
// would look like the system (rust-shell-global-dialog-bridge.md, "Security Boundary").

/** Whether `name` reads as the system's own: "AppMageOS", "AppMage OS Update", "System". */
export function readsAsSystem(name) {
  const plain = String(name ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return plain.includes("appmage") || plain === "system";
}

/** Line breaks, control characters and direction overrides: with them a name can show as another one. */
export const HIDDEN_IN_NAMES = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** An app's own words inside a question of the system: one short line, without characters that hide or reorder it. */
export function shortAppText(text, max = 60) {
  const line = String(text ?? "").replace(/[\p{Cc}\u2028\u2029\s]+/gu, " ").replace(/[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, "").trim();
  const signs = Array.from(line);
  return signs.length > max ? `${signs.slice(0, max - 1).join("").trimEnd()}…` : line;
}
