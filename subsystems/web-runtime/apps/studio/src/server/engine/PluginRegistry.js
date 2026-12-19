// Plugin registry (spec §5). Every extension point is a plugin with a
// manifest (id, kind, version, description, parameter schema, license,
// executors it supports) and an implementation object. Built-ins register
// through the same API as third-party plugins.
import { z } from "@appmage/app-sdk/server";

export const PLUGIN_KINDS = Object.freeze([
  "source", "effect", "transition", "audio", "ai-task", "template", "exporter", "destination", "publisher",
]);

const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,80}$/),
  kind: z.enum(PLUGIN_KINDS),
  version: z.string().default("1.0.0"),
  title: z.string().min(1),
  description: z.string().min(1),
  license: z.string().default("AppMageOS"),
  executors: z.array(z.enum(["offline", "live"])).default(["offline"]),
  capabilities: z.array(z.string()).default([]), // central AI capabilities required (ai-task)
  reads: z.array(z.enum(["assets", "structure", "presentation"])).default([]), // exporters
}).strict();

export class PluginRegistry {
  constructor() {
    this.plugins = new Map();
    // Bumped on every registration: a compile cached against an older generation is out of date (a template reloaded).
    this.generation = 0;
  }

  /**
   * @param {object} manifest see ManifestSchema
   * @param {import("zod").ZodTypeAny} params parameter schema (zod)
   * @param {object} impl implementation hooks for the plugin kind
   * @param {{replace?: boolean}} [options] replace: swap an earlier registration of the same id (a reloaded template)
   */
  register(manifest, params, impl = {}, { replace = false } = {}) {
    const m = ManifestSchema.parse(manifest);
    if (this.plugins.has(m.id) && !replace) throw new Error(`plugin already registered: ${m.id}`);
    this.plugins.set(m.id, { manifest: m, params: params ?? z.object({}).passthrough(), impl });
    this.generation += 1;
    return m.id;
  }

  has(id) { return this.plugins.has(id); }

  get(id) {
    const p = this.plugins.get(id);
    if (!p) throw new Error(`unknown plugin: ${id}`);
    return p;
  }

  list(kind) {
    return [...this.plugins.values()]
      .filter(p => !kind || p.manifest.kind === kind)
      .map(p => ({ ...p.manifest }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Manifest plus JSON-Schema-ish parameter description agents can read. */
  describe(id) {
    const p = this.get(id);
    return { ...p.manifest, parameters: describeZod(p.params) };
  }

  /** Validate parameters for `id`; returns parsed params (defaults applied). */
  parseParams(id, params) {
    return this.get(id).params.parse(params ?? {});
  }
}

/** Compact, dependency-free description of a zod schema for agents. */
export function describeZod(schema) {
  const def = schema?._def;
  if (!def) return { type: "unknown" };
  const t = def.typeName;
  const desc = def.description ? { description: def.description } : {};
  switch (t) {
    case "ZodObject": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape;
      const properties = {};
      const required = [];
      for (const [k, v] of Object.entries(shape)) {
        properties[k] = describeZod(v);
        if (!v.isOptional()) required.push(k);
      }
      return { type: "object", properties, required, ...desc };
    }
    case "ZodString": return { type: "string", ...desc };
    case "ZodNumber": {
      const out = { type: "number", ...desc };
      for (const c of def.checks ?? []) { if (c.kind === "min") out.minimum = c.value; if (c.kind === "max") out.maximum = c.value; if (c.kind === "int") out.type = "integer"; }
      return out;
    }
    case "ZodBoolean": return { type: "boolean", ...desc };
    case "ZodEnum": return { type: "string", enum: [...def.values], ...desc };
    case "ZodArray": return { type: "array", items: describeZod(def.type), ...desc };
    case "ZodOptional": return { ...describeZod(def.innerType), optional: true };
    case "ZodNullable": return { ...describeZod(def.innerType), nullable: true };
    case "ZodDefault": return { ...describeZod(def.innerType), default: def.defaultValue() };
    case "ZodRecord": return { type: "object", additionalProperties: describeZod(def.valueType), ...desc };
    case "ZodLiteral": return { const: def.value, ...desc };
    case "ZodEffects": return describeZod(def.schema);
    default: return { type: t?.replace(/^Zod/, "").toLowerCase() ?? "unknown", ...desc };
  }
}
