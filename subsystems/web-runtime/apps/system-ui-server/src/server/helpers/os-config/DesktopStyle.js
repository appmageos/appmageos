// Desktop styles (themes) by the name people use. What a theme looks like is its own data
// (`looksLike` in its JSON: ["mac", "macos"]), so "make it look like a Mac" finds it without code
// naming any theme. Where several themes look like the same system, the one marked `flagship`
// is meant; "the default look" is the one marked `default`.

const words = (text) => String(text || "").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
const DEFAULT_WORDS = new Set(["default", "normal", "standard", "original"]);

/** What a theme looks like, for people: ["mac", ...] from its data. */
export function looksLike(theme) {
  return Array.isArray(theme?.looksLike) ? theme.looksLike : [];
}

/** The systems a style can look like, as people name them ("make it look like Windows"). */
const SYSTEM_NAMES = { mac: "Mac", macos: "macOS", apple: "Mac", windows: "Windows", microsoft: "Windows", ubuntu: "Ubuntu", gnome: "GNOME", kde: "KDE", chromeos: "ChromeOS", elementary: "elementary OS" };

/**
 * What people call a style on screen: the system it looks like when it looks like one ("Windows"
 * for Slate: the person asked "make it look like Windows", 2026-12-10 showcase), else its name.
 */
export function styleLabel(theme) {
  const system = looksLike(theme).map((w) => SYSTEM_NAMES[String(w).toLowerCase()]).find(Boolean);
  return system || theme?.name || theme?.id || "";
}

/** One line per style: id, name, what it looks like, installed or in App Center, current. */
export function describeStyles(themes, currentId) {
  return themes.map((t) => ({
    id: t.id, name: t.name, looksLike: looksLike(t)[0] || null,
    ...(t.description ? { description: t.description } : {}),
    installed: !t.inStore, ...(t.id === currentId ? { current: true } : {}),
  }));
}

/**
 * The theme a request names: its id, its name, or the system it looks like ("mac", "windows").
 * Installed themes win over App Center ones, then the flagship of a look; among equals the first
 * listed (user themes first).
 */
export function matchStyle(themes, request) {
  const text = String(request || "").trim().toLowerCase();
  if (!text) return null;
  const asked = new Set(words(text));
  const score = (t) => {
    if (t.id.toLowerCase() === text || String(t.name || "").toLowerCase() === text) return 4;
    const name = words(`${t.id} ${t.name}`);
    if (name.some((w) => w.length > 2 && asked.has(w) && !DEFAULT_WORDS.has(w))) return 3;
    if (looksLike(t).some((w) => asked.has(w))) return 2;
    if (t.default && [...asked].some((w) => DEFAULT_WORDS.has(w))) return 2;
    return 0;
  };
  let best = null;
  for (const t of themes) {
    const s = score(t);
    if (!s) continue;
    const rank = s * 4 + (t.inStore ? 0 : 2) + (t.flagship ? 1 : 0);
    if (!best || rank > best.rank) best = { t, rank };
  }
  return best?.t || null;
}
