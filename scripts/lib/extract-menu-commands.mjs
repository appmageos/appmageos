import { createRequire } from "node:module";
import path from "node:path";

// Mirror the base's literal menu registration rule, without evaluating callbacks
// or treating a sibling object's action as part of an earlier menu entry.
export function extractMenuCommandIds(source, root) {
  const require = createRequire(path.join(root, "subsystems/web-runtime/apps/system-ui-server/package.json"));
  const ast = require("@babel/parser").parse(source, { sourceType: "module" });
  const ids = new Set(), pending = [ast.program];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if (node.type === "ObjectExpression" && node.properties.every(property => property.type !== "SpreadElement" && !property.computed)) {
      const properties = new Map(node.properties.map(property => [property.key?.name || property.key?.value, property]));
      const id = properties.get("id")?.value;
      const action = properties.get("action");
      const callback = action?.type === "ObjectMethod" && action.kind === "method"
        || action?.type === "ObjectProperty" && ["ArrowFunctionExpression", "FunctionExpression"].includes(action.value?.type);
      // commandId entries invoke that existing component command; their menu
      // entry IDs are not separately callable UiController commands.
      if (!properties.has("commandId") && id?.type === "StringLiteral" && /^[a-z][a-z0-9.-]*\.[a-z0-9.-]+$/u.test(id.value) && callback) ids.add(id.value);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === "object" && typeof value.type === "string") pending.push(value);
    }
  }
  return [...ids].sort();
}
