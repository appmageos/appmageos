import { protocolError } from "../shared/protocol.js";

/** "RPC parameters are invalid: id is required; mode must be one of copy, move". The issues stay
 * in details; the message says them too, because a caller often shows only the message (corpus
 * run 20: the Assistant retried blind on a bare "RPC parameters are invalid"). */
export function invalidParams(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const said = list.slice(0, 4).map((issue) => {
    const at = Array.isArray(issue?.path) && issue.path.length ? issue.path.join(".") : "params";
    if (issue?.code === "invalid_type" && (issue.received === "undefined" || /required/iu.test(issue.message || ""))) return `${at} is required`;
    if (issue?.code === "unrecognized_keys" && Array.isArray(issue.keys)) return `unknown ${issue.keys.join(", ")}`;
    if (Array.isArray(issue?.options)) return `${at} must be one of ${issue.options.join(", ")}`;
    return `${at}: ${issue?.message || "invalid"}`;
  });
  const more = list.length > 4 ? `; and ${list.length - 4} more` : "";
  return protocolError("INVALID_PARAMS", said.length ? `RPC parameters are invalid: ${said.join("; ")}${more}` : "RPC parameters are invalid", issues);
}

export function validate(schema, value) {
  if (!schema) return value;
  if (typeof schema.safeParse === "function") {
    const result = schema.safeParse(value);
    if (!result.success) throw invalidParams(result.error?.issues);
    return result.data;
  }
  if (typeof schema === "function") {
    const result = schema(value);
    if (result === false) throw protocolError("INVALID_PARAMS", "RPC parameters are invalid");
    return result === true || result === undefined ? value : result;
  }
  throw new TypeError("Unsupported RPC schema");
}
