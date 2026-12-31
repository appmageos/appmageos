// The web address of an entry, for the card, its dialog, its button and the Assistant's commands
// alike: a login that the Browser saved has only its site (`origin`).
export function credentialAddress(attributes = {}) {
  return String(attributes?.url || attributes?.website || attributes?.origin || "").trim();
}

/** The http(s) page of an entry, as a URL; a bare host gets https://. Null when it has none that is safe to open. */
export function credentialPage(attributes) {
  const raw = credentialAddress(attributes);
  if (!raw) return null;
  try {
    const page = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`);
    return ["http:", "https:"].includes(page.protocol) ? page : null;
  } catch { return null; }
}
