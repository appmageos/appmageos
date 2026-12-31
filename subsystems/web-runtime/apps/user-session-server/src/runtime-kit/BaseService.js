import { BaseClass } from "./BaseClass.js";

export class BaseService extends BaseClass {
  constructor(appServer, config = {}) {
    super(appServer);
    this.config = deepMerge(this.constructor.getDefaultConfig?.(appServer) || {}, config);
    this.contextManager = appServer?.getContextManager?.();
  }

  async initialize() {}
  /** The end of the session (ServiceRegistry calls only this): a service that has onServerStop() gets it here. */
  async destroy() { await this.onServerStop?.(); }
  static capabilities() { return { reloadable: false }; }
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? deepMerge(result[key], value) : value;
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class BaseMiddleware extends BaseClass {
  constructor(appServer, config = {}) {
    super(appServer);
    this.config = config;
  }
  async initialize() {}
  async execute() {}
  async filter(response) { return response; }
}

