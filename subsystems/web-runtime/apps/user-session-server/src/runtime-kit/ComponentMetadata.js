const methods = new WeakMap();

export function defineRpcMethod(targetClass, methodName, metadata = {}) {
  const current = new Map(methods.get(targetClass) || []);
  current.set(methodName, Object.freeze({ ...metadata }));
  methods.set(targetClass, current);
  return targetClass;
}

export function getRpcMethods(targetClass) {
  const inherited = Object.getPrototypeOf(targetClass);
  const localMap = methods.get(targetClass) || new Map();

  return new Map([
    ...(inherited ? getRpcMethods(inherited) : []),
    ...localMap
  ]);
}

export function rpcMethod(metadata = {}) {
  return (value, context, descriptor) => {
    if (typeof context === "string") {
      // Legacy Babel descriptor format
      const targetClass = value.constructor;
      defineRpcMethod(targetClass, context, metadata);
      return descriptor;
    }
    // Standard ES decorator format
    context?.addInitializer?.(function registerMetadata() {
      defineRpcMethod(this.constructor, context.name, metadata);
    });
    return value;
  };
}

