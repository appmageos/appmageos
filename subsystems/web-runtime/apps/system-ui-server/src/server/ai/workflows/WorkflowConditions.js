// Conditions are data rules, not code. One rule reads one field of the run's data and
// compares it: { "field": "event.subject", "contains": "invoice" }. Rules combine with
// { "all": [...] }, { "any": [...] } and { "not": rule }. Values may be templates.
import { parsePath, getPath, resolveTemplates, refsIn } from "./WorkflowTemplates.js";

export const OPERATORS = Object.freeze(["equals", "notEquals", "contains", "notContains", "matches", "gt", "gte", "lt", "lte", "exists", "in"]);
const NUMERIC = new Set(["gt", "gte", "lt", "lte"]);
const MAX_RULES = 64;

/**
 * Problems with a condition, each { path, message, expected }, plus the fields and templates it
 * reads (for the validator's reference check).
 */
export function checkCondition(cond, { depth = 0, count = { n: 0 } } = {}) {
  const problems = [];
  const reads = [];
  const add = (message, expected) => problems.push({ message, expected });
  if (++count.n > MAX_RULES) return { problems: [{ message: `A condition may have at most ${MAX_RULES} rules`, expected: "fewer rules" }], reads };
  if (!cond || typeof cond !== "object" || Array.isArray(cond)) {
    add("A condition must be an object", '{"field": "event.subject", "contains": "invoice"}, or {"all": [...]} / {"any": [...]} / {"not": {...}}');
    return { problems, reads };
  }
  if (depth > 6) return { problems: [{ message: "Conditions nest at most 6 deep", expected: "a flatter condition" }], reads };
  const keys = Object.keys(cond);
  const group = ["all", "any", "not"].filter((k) => k in cond);
  if (group.length) {
    if (keys.length !== 1) add(`"${group[0]}" stands alone in its object; found also ${keys.filter((k) => k !== group[0]).join(", ")}`, `{"${group[0]}": ...}`);
    const inner = group[0] === "not" ? [cond.not] : cond[group[0]];
    if (group[0] !== "not" && (!Array.isArray(inner) || !inner.length)) add(`"${group[0]}" needs a non-empty list of conditions`, `{"${group[0]}": [{...}, {...}]}`);
    for (const part of Array.isArray(inner) ? inner : []) {
      const sub = checkCondition(part, { depth: depth + 1, count });
      problems.push(...sub.problems);
      reads.push(...sub.reads);
    }
    return { problems, reads };
  }
  if (typeof cond.field !== "string" || !cond.field) {
    add('A rule needs "field": the data it reads', '"field": "event.subject"');
    return { problems, reads };
  }
  if (cond.field.includes("{{")) add(`"field" is a plain path, not a template: "${cond.field}"`, '"field": "steps.unread.result.count"');
  else if (!parsePath(cond.field)) add(`"field" "${cond.field}" is not a path`, "a path like event.file.name or steps.check.result.items[0]");
  else reads.push(cond.field);
  const ops = OPERATORS.filter((op) => op in cond);
  const extra = keys.filter((k) => k !== "field" && k !== "ignoreCase" && !OPERATORS.includes(k));
  if (extra.length) add(`Unknown key${extra.length > 1 ? "s" : ""} in a rule: ${extra.join(", ")}`, `one operator of ${OPERATORS.join(", ")}`);
  if (ops.length !== 1) {
    add(ops.length ? `A rule has one operator; found ${ops.join(", ")}` : "A rule needs one operator", OPERATORS.join(", "));
    return { problems, reads };
  }
  const [op] = ops;
  const value = cond[op];
  reads.push(...refsIn(value).map((ref) => ({ template: ref })));
  const template = typeof value === "string" && value.includes("{{");
  if (NUMERIC.has(op) && !template && !Number.isFinite(value)) add(`"${op}" compares numbers; got ${JSON.stringify(value)}`, `"${op}": 10`);
  if (op === "exists" && typeof value !== "boolean") add('"exists" is true or false', '"exists": true');
  if (op === "in" && !template && !Array.isArray(value)) add('"in" needs a list', '"in": ["a", "b"]');
  if (op === "matches") {
    if (typeof value !== "string" || template) add('"matches" needs a regular expression as text (no template)', '"matches": "^invoice"');
    else {
      try { new RegExp(value, "u"); } catch (error) { add(`"matches" is not a valid regular expression: ${error.message}`, "a valid regular expression"); }
      if (value.length > 300) add('"matches" is at most 300 characters', "a shorter pattern");
    }
  }
  if ("ignoreCase" in cond && typeof cond.ignoreCase !== "boolean") add('"ignoreCase" is true or false', '"ignoreCase": true');
  return { problems, reads };
}

const text = (value, ignoreCase) => (ignoreCase ? String(value).toLowerCase() : String(value));
const contains = (actual, expected, ic) => (Array.isArray(actual) ? actual.some((item) => same(item, expected, ic))
  : actual !== undefined && actual !== null && text(actual, ic).includes(text(expected, ic)));
const same = (a, b, ic) => (ic && typeof a === "string" && typeof b === "string" ? text(a, true) === text(b, true) : JSON.stringify(a) === JSON.stringify(b));

/** Whether a condition holds for the run's data. Missing fields are simply absent (exists: false). */
export function evalCondition(cond, data) {
  if ("all" in cond) return cond.all.every((part) => evalCondition(part, data));
  if ("any" in cond) return cond.any.some((part) => evalCondition(part, data));
  if ("not" in cond) return !evalCondition(cond.not, data);
  const actual = getPath(data, parsePath(cond.field) || []);
  const op = OPERATORS.find((key) => key in cond);
  const expected = op === "matches" ? cond[op] : resolveTemplates(cond[op], data);
  const ic = cond.ignoreCase === true;
  switch (op) {
    case "exists": return (actual !== undefined && actual !== null) === expected;
    case "equals": return same(actual, expected, ic);
    case "notEquals": return !same(actual, expected, ic);
    case "contains":
      return contains(actual, expected, ic);
    case "notContains": return !contains(actual, expected, ic);
    case "matches": return actual !== undefined && actual !== null && new RegExp(expected, ic ? "iu" : "u").test(String(actual));
    case "gt": return Number(actual) > Number(expected);
    case "gte": return Number(actual) >= Number(expected);
    case "lt": return Number(actual) < Number(expected);
    case "lte": return Number(actual) <= Number(expected);
    case "in": return Array.isArray(expected) && expected.some((item) => (ic && typeof item === "string" ? text(item, true) === text(actual, true) : JSON.stringify(item) === JSON.stringify(actual)));
    default: return false;
  }
}
