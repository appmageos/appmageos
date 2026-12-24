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
