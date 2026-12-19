export class ComponentBase {
  constructor(config = {}) {
    this.config = config;
  }
  setupLanguageListener() {}
  applyStyles() {}
  async initialize() {}
  registerHotkey() {}
  async createManagedComponent(type, parent, config) {
    return null;
  }
}
