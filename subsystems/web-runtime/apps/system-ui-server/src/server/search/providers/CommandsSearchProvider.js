import { OmniSearchProvider } from "../OmniSearchProvider.js";

/**
 * CommandsSearchProvider: Matches executable binaries from system PATH.
 */
export class CommandsSearchProvider extends OmniSearchProvider {
  static id = "commands";
  static holds = { none: "names of programs" };
  static label = "Terminal Commands";
  static icon = "bi bi-terminal-fill";
  static priority = 45;
  static defaultEnabled = true;

  async search(query) {
    const q = query.trim().toLowerCase();
    if (!q || q.length < 2 || q.startsWith("/") || q.startsWith("~")) return [];

    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry || !Array.isArray(registry.cachedPathBinaries)) return [];

    const matches = registry.cachedPathBinaries.filter(b => b.toLowerCase().startsWith(q));
    const results = [];

    for (const bin of matches.slice(0, 8)) {
      results.push(
        this.createResult({
          id: `cmd:${bin}`,
          title: bin,
          subtitle: `Run '${bin}' in Terminal`,
          icon: "bi bi-terminal",
          category: "Terminal Commands",
          badge: "CLI",
          score: bin === q ? 400 : 250,
          actions: [
            { id: "default", label: "Run in Terminal", icon: "bi bi-play-circle-fill" }
          ],
          payload: {
            command: bin
          }
        })
      );
    }

    return results;
  }

  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const command = item.payload?.command || item.rawId.replace(/^cmd:/, "");
    return registry.launchApp("org.appmage.Terminal", {
      tab: JSON.stringify({ command })
    });
  }
}
