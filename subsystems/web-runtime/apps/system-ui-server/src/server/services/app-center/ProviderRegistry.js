import { ArchSource, UbuntuSource } from "./PackageSource.js";
import { ExtensionSource } from "./ExtensionSource.js";
import { SystemSource } from "./SystemSource.js";
import { FlatpakSource } from "./FlatpakSource.js";
import { AndroidSource } from "./AndroidSource.js";
import { WineSource } from "./WineSource.js";
import { CliSource } from "./CliSource.js";
import { OciSource } from "./OciSource.js";
import { StoreSource } from "./StoreSource.js";
import { DesktopSource } from "./DesktopSource.js";

const sources = [ExtensionSource, SystemSource, FlatpakSource, AndroidSource, WineSource, CliSource, OciSource, StoreSource, DesktopSource, UbuntuSource, ArchSource];

/** Only code-owned providers can execute operations. Repository metadata is data. */
export class ProviderRegistry {
  constructor(center) {
    this.entries = new Map();
    for (const Source of sources) {
      const { id } = Source.definition;
      if (this.entries.has(id)) throw new Error("Duplicate provider " + id);
      this.entries.set(id, new Source(center));
    }
  }

  get(id) {
    const provider = this.entries.get(id);
    if (!provider) throw new Error("Unknown provider " + id);
    return provider;
  }

  select(id = "all") {
    if (id !== "all") return [this.get(id)];
    return [...this.entries.values()].filter(item => !item.definition.registryOwned);
  }
}
