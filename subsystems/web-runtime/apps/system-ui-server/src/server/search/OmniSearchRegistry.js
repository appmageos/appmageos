import { CatalogSearchProvider } from "./providers/CatalogSearchProvider.js";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CalculatorProvider } from "./providers/CalculatorProvider.js";
import { UnitsConverterProvider } from "./providers/UnitsConverterProvider.js";
import { CurrencyConverterProvider } from "./providers/CurrencyConverterProvider.js";
import { TimezoneProvider } from "./providers/TimezoneProvider.js";
import { AppsSearchProvider } from "./providers/AppsSearchProvider.js";
import { SettingsSearchProvider } from "./providers/SettingsSearchProvider.js";
import { ContactsSearchProvider } from "./providers/ContactsSearchProvider.js";
import { SystemActionsSearchProvider } from "./providers/SystemActionsSearchProvider.js";
import { FilesystemSearchProvider } from "./providers/FilesystemSearchProvider.js";
import { CommandsSearchProvider } from "./providers/CommandsSearchProvider.js";
import { WebSearchProvider } from "./providers/WebSearchProvider.js";
import { MachinesSearchProvider } from "./providers/MachinesSearchProvider.js";
import { ProjectsSearchProvider } from "./providers/ProjectsSearchProvider.js";
import { StudioSearchProvider } from "./providers/StudioSearchProvider.js";
import { ExperiencesSearchProvider } from "./providers/ExperiencesSearchProvider.js";
import { FileIndexSearchProvider } from "./providers/FileIndexSearchProvider.js";
import { WindowsSearchProvider } from "./providers/WindowsSearchProvider.js";
import { HelpSearchProvider } from "./providers/HelpSearchProvider.js";
import { ClipboardSearchProvider } from "./providers/ClipboardSearchProvider.js";

/**
 * OmniSearchRegistry: Manages trusted search provider instances and configuration.
 */
export class OmniSearchRegistry extends BaseClass {
  constructor(appServer, options = {}) {
    super(appServer);
    this.options = options;
    this.providers = new Map();
    this.config = { providers: {} };
  }

  async initialize(userConfig = {}) {
    this.config = userConfig || { providers: {} };

    // Register trusted built-in v1 providers
    const builtinClasses = [
      CalculatorProvider,
      UnitsConverterProvider,
      CurrencyConverterProvider,
      TimezoneProvider,
      AppsSearchProvider,
      CatalogSearchProvider,
      SettingsSearchProvider,
      ContactsSearchProvider,
      SystemActionsSearchProvider,
      FilesystemSearchProvider,
      CommandsSearchProvider,
      WebSearchProvider,
      MachinesSearchProvider,
      ProjectsSearchProvider,
      StudioSearchProvider,
      ExperiencesSearchProvider,
      FileIndexSearchProvider,
      WindowsSearchProvider,
      ClipboardSearchProvider,
      HelpSearchProvider
    ];

    for (const ProviderClass of builtinClasses) {
      const providerId = ProviderClass.id;
      const providerConfig = this.config.providers?.[providerId] || {};
      const instance = new ProviderClass(this.appServer, providerConfig);
      await instance.initialize();
      this.providers.set(providerId, instance);
    }
  }

  getProvider(id) {
    return this.providers.get(id);
  }

  getActiveProviders() {
    return Array.from(this.providers.values())
      .filter(p => p.enabled)
      .sort((a, b) => a.priority - b.priority);
  }

  updateConfig(newConfig = {}) {
    this.config = newConfig;
    for (const [id, provider] of this.providers.entries()) {
      const pConf = newConfig.providers?.[id];
      if (pConf) {
        provider.config = { ...provider.config, ...pConf };
      }
    }
  }

  listProviders() {
    return Array.from(this.providers.values()).map(p => ({
      id: p.id,
      label: p.label,
      icon: p.icon,
      priority: p.priority,
      enabled: p.enabled
    }));
  }

  async destroy() {
    for (const provider of this.providers.values()) {
      await provider.destroy().catch(() => {});
    }
    this.providers.clear();
  }
}
