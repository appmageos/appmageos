// An RPC's zod schema drops keys it does not know, so a call the Assistant made with a
// parameter the method does not take ran without it and reported success: setDndEnabled
// { enabled: true, minutes: 45 } turned Do Not Disturb on with no end and the reply said "for the
// next forty-five minutes" (2026-12-07 run 170113, g.ctx.longer). The Assistant's calls are
// refused instead, naming the parameters the method does take, so the model finds the method
// that does what the extra parameter asks (setFocusMode takes minutes).

/** The object schema under optional/default/nullable/effects wrappers, and its preprocessors. */
function objectOf(schema) {
  const preprocess = [];
  let current = schema;
  for (let depth = 0; current && depth < 12; depth += 1) {
    const def = current._def || {};
    switch (def.typeName) {
      case "ZodObject":
        return { object: current, preprocess };
      case "ZodOptional":
      case "ZodNullable":
      case "ZodDefault":
      case "ZodCatch":
      case "ZodReadonly":
      case "ZodBranded":
        current = def.innerType || def.type;
        break;
      case "ZodEffects":
        if (def.effect?.type === "preprocess" && typeof def.effect.transform === "function") preprocess.push(def.effect.transform);
        current = def.schema;
        break;
      case "ZodLazy":
        current = typeof def.getter === "function" ? def.getter() : null;
        break;
      default:
        return null;
    }
  }
  return null;
}

/**
 * The top-level parameter names a schema would silently drop: [] when it keeps or refuses them
 * itself (passthrough, strict, catchall, not an object schema).
 * @param {object|null} schema  a zod schema
 * @param {object} params
 * @returns {{ unknown: string[], known: string[] }}
 */
export function unknownParams(schema, params) {
  const none = { unknown: [], known: [] };
  if (!schema || !params || typeof params !== "object" || Array.isArray(params)) return none;
  const found = objectOf(schema);
  if (!found) return none;
  const def = found.object._def || {};
  if (def.unknownKeys !== "strip") return none; // strict refuses them itself; passthrough keeps them
  if (def.catchall && def.catchall._def?.typeName !== "ZodNever") return none;
  let value = params;
  // A preprocessor may take aliases ("position" for slot): judge what it hands the object.
  for (const transform of found.preprocess) {
    try {
      value = transform(value, { addIssue: () => {}, path: [] });
    } catch {
      return none;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return none;
  const shape = typeof def.shape === "function" ? def.shape() : def.shape || {};
  const known = Object.keys(shape);
  return { unknown: Object.keys(value).filter((key) => !(key in shape) && value[key] !== undefined), known };
}

/**
 * 2026-12-10 default, b2 (voice): "Move my design review to tomorrow." The first
 * CalendarRpc.updateEvent call had patch: {}, ran as a change that changed nothing, and spent a
 * step of the voice turn. A change given an object of changes with nothing in it is refused before
 * it runs. Returns the parameter name ("patch") or null.
 * @param {object|null} schema  a zod schema
 * @param {object} params
 * @returns {string|null}
 */
export function emptyChange(schema, params) {
  if (!schema || !params || typeof params !== "object" || Array.isArray(params)) return null;
  const found = objectOf(schema);
  if (!found) return null;
  const def = found.object._def || {};
  const shape = typeof def.shape === "function" ? def.shape() : def.shape || {};
  for (const [key, field] of Object.entries(shape)) {
    const value = params[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    if (Object.values(value).some((v) => v !== undefined)) continue;
    const inner = objectOf(field);
    if (!inner) continue;
    const innerDef = inner.object._def || {};
    const fields = Object.values(typeof innerDef.shape === "function" ? innerDef.shape() : innerDef.shape || {});
    // Every field optional: the object is a list of changes, and an empty one changes nothing -- unless another
    // object parameter carries the change (s07a, 2026-12-10: documentCreate {input: {title, body}, options: {}} was
    // refused as "nothing to change (options is empty)").
    const carried = Object.entries(params).some(([other, v]) => other !== key && v && typeof v === "object" && !Array.isArray(v) && Object.values(v).some((x) => x !== undefined));
    if (fields.length && fields.every((f) => f?.isOptional?.()) && !carried) return key;
  }
  return null;
}
