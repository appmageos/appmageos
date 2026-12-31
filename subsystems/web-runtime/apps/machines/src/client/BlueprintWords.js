/** The kinds "New Blueprint" offers. A blueprint saved from a workload has the service's own word for none. */
export const BLUEPRINT_KINDS = { development: "Developer Workbench", "ai-ml": "AI / Machine Learning", "web-database": "Web & Database", "os-systems": "Operating System Engineering" };

/**
 * What is shown of a blueprint. All of them are the person's own, so name and description stand as written: `skipTitle` and
 * `skipDescription` say that the element around that text gets data-i18n-skip.
 */
export function blueprintWords(blueprint, t) {
  const name = blueprint?.metadata?.name || blueprint?.name, description = blueprint?.metadata?.description || blueprint?.description;
  const kind = blueprint?.metadata?.category;
  return { title: name || t("Blueprint"), description: description || "", category: t(Object.hasOwn(BLUEPRINT_KINDS, kind || "") ? BLUEPRINT_KINDS[kind] : "Custom Stack"),
    skipTitle: Boolean(name), skipDescription: Boolean(description) };
}

/** The declared parameters of a blueprint as rows: what has to be given before it can be deployed. */
export const blueprintParameters = (blueprint) => Object.entries(blueprint?.parameters || {})
  .map(([name, spec]) => ({ name, type: spec?.type || "string", description: spec?.description || "", required: spec?.required === true && spec?.defaultValue === undefined, defaultValue: spec?.defaultValue }));

/** GIVEN ([{ name, value }] of text) as the service takes it: each value in its declared type. An empty one falls back to its default. */
export function parameterValues(blueprint, given = []) {
  const types = new Map(blueprintParameters(blueprint).map(row => [row.name, row.type]));
  const values = {};
  for (const { name, value } of given) {
    const text = String(value).trim();
    if (!text) continue;
    const type = types.get(name);
    values[name] = type === "number" && Number.isFinite(Number(text)) ? Number(text) : type === "boolean" && ["true", "false"].includes(text) ? text === "true" : String(value);
  }
  return values;
}
