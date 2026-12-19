// Field shapes callers commonly send to Studio RPCs, read as the shape the schema means (s09d on a test VM, 2026-12-11:
// projectCreate failed twice on camera with `formats: [{name, width, height}]` and `actor: {kind, name}`, and
// assetsImport once with `license: {kind: "own"}`). Each is unambiguous; anything else is left for the schema to refuse.

/** An actor given as an object ({name}, {kind}) is its name. */
export function actorAlias(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const name = value.name ?? value.id ?? value.kind;
    return typeof name === "string" && name ? name : value;
  }
  return value;
}

/** A format named with `name` (and no id) has that name as its id. */
export function formatAlias(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { name, ...rest } = value;
  if (name === undefined) return value;
  if (rest.id === undefined && typeof name === "string") return { ...rest, id: name };
  if (rest.id === name) return rest;
  return value;
}

/** A license object naming its id as kind or type ({kind: "own"}) is the license with that id. */
export function licenseAlias(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.id !== undefined) return value;
  const { kind, type, ...rest } = value;
  const id = kind ?? type;
  return typeof id === "string" && id && !(kind !== undefined && type !== undefined) ? { ...rest, id } : value;
}
