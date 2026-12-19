// Find an app the way people name it ("settings", "Text Editor", "files"), not only by
// its id (org.appmage.Settings). Run 19: launchApp {app: "settings"} failed for want of an id.

const norm = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/gu, "");

/** The app with this id or name, or null when none or several match equally well. */
export function appByName(apps, wanted) {
  if (!wanted) return null;
  const exact = apps.find((a) => a.id === wanted);
  if (exact) return exact;
  const want = norm(wanted);
  if (!want) return null;
  const score = (a) => {
    const last = norm(String(a.id || "").split(".").pop());
    if (norm(a.id) === want) return 4;
    if (norm(a.name) === want || last === want) return 3;
    if (want.length >= 4 && (norm(a.name).startsWith(want) || last.startsWith(want))) return 2;
    return 0;
  };
  const ranked = apps.map((a) => ({ a, s: score(a) })).filter((x) => x.s > 0).sort((x, y) => y.s - x.s);
  if (!ranked.length || (ranked[1] && ranked[1].s === ranked[0].s)) {
    // "media-player", "wallet app": a trailing generic word names the same app.
    const bare = String(wanted).replace(/[\s_-]*(app|application|player|program)$/iu, "");
    return !ranked.length && bare && bare !== String(wanted) ? appByName(apps, bare) : null;
  }
  return ranked[0].a;
}
