import { zodToJsonSchema } from "zod-to-json-schema";

const DIALECT = "https://json-schema.org/draft/2020-12/schema";

export function buildSchemaCatalog(schemas, requestedName = null) {
  const selected = requestedName ? { [requestedName]: schemas[requestedName] } : schemas;
  if (requestedName && !schemas[requestedName]) {
    const error = new Error(`Unknown schema: ${requestedName}`);
    error.code = "SCHEMA_NOT_FOUND";
    throw error;
  }
  return {
    schemaVersion: 1,
    dialect: DIALECT,
    schemas: Object.fromEntries(Object.entries(selected).map(([name, schema]) => {
      const converted = zodToJsonSchema(schema, { name, target: "jsonSchema2019-09", $refStrategy: "root" });
      return [name, { ...converted, $schema: DIALECT }];
    }))
  };
}
