// `{{event.file.path}}`-style references in workflow values. A value that is exactly one
// template keeps its type (a list stays a list); a template inside longer text is written in as
// text. Nothing is evaluated: a template is only a path into the run's data.

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/gu;
const WHOLE = /^\{\{\s*([^{}]*?)\s*\}\}$/u;
const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]*$/u;

export class TemplateError extends Error {
  constructor(code, message, ref) {
    super(message);
    this.code = code;
    this.ref = ref;
  }
}

/** "steps.find.result.items[0].id" -> ["steps","find","result","items",0,"id"], or null when malformed. */
export function parsePath(text) {
  const out = [];
  for (const piece of String(text ?? "").split(".")) {
    const match = piece.match(/^([^[\]]+)((?:\[\d+\])*)$/u);
    if (!match || !SEGMENT.test(match[1])) return null;
    out.push(match[1]);
    for (const index of match[2].matchAll(/\[(\d+)\]/gu)) out.push(Number(index[1]));
  }
  return out.length ? out : null;
}

export function getPath(data, path) {
  let value = data;
  for (const part of path) {
    if (value === null || value === undefined) return undefined;
    value = typeof part === "number" ? (Array.isArray(value) ? value[part] : undefined) : (Object.hasOwn(Object(value), part) ? value[part] : undefined);
  }
  return value;
}

/** Every template reference inside a value (strings in objects and arrays, keys excluded). */
export function refsIn(value, found = []) {
  if (typeof value === "string") {
    for (const match of value.matchAll(TEMPLATE)) found.push(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) refsIn(item, found);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) refsIn(item, found);
  }
  return found;
}

export const hasTemplate = (value) => refsIn(value).length > 0;

function lookup(ref, data) {
  const path = parsePath(ref);
  if (!path) throw new TemplateError("TEMPLATE_MALFORMED", `"{{${ref}}}" is not a path like event.file.path`, ref);
  const value = getPath(data, path);
  if (value === undefined) throw new TemplateError("TEMPLATE_UNRESOLVED", `"{{${ref}}}" has no value in this run`, ref);
  return value;
}

/** The value with every template replaced from data; throws TemplateError when one has no value. */
export function resolveTemplates(value, data) {
  if (typeof value === "string") {
    const whole = value.match(WHOLE);
    if (whole) return lookup(whole[1], data);
    return value.replace(TEMPLATE, (_, ref) => {
      const found = lookup(ref, data);
      return typeof found === "string" ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplates(item, data));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveTemplates(item, data)]));
  return value;
}
