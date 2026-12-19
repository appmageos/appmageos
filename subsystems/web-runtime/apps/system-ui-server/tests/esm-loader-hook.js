export async function resolve(specifier, context, nextResolve) {
  if (specifier === "/core/ComponentBase.js" || specifier.startsWith("/core/")) {
    return {
      shortCircuit: true,
      url: new URL("./mocks/ComponentBase.js", import.meta.url).href,
    };
  }
  return nextResolve(specifier, context);
}
