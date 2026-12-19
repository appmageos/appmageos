// Parameters an os command built from its own spec: the paths it declares were read from its inputs and travel
// with the call (args.paths). A call the model wrote itself can name a file and leave that out.
const built = new WeakSet();
export const markBuiltFromSpec = (params) => { if (params && typeof params === "object") built.add(params); return params; };
export const isBuiltFromSpec = (params) => Boolean(params) && typeof params === "object" && built.has(params);
