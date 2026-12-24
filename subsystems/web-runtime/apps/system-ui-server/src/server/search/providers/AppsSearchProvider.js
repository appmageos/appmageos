import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { execCommand } from "../../helpers/desktop-exec.js";
import { ASSISTANT_APP_ID, VOICE_LAUNCH_ACTION, voiceLaunchOptions } from "../../desktop/AssistantVoiceSurface.js";

/**
 * AppsSearchProvider: Searches registered applications and Freedesktop desktop actions.
 */
export class AppsSearchProvider extends OmniSearchProvider {
  static id = "apps";
  static label = "Applications";
  static icon = "bi bi-grid-3x3-gap-fill";
  static priority = 20;
  static defaultEnabled = true;

  async getAppRegistry() {
    return this.appServer.getService("DesktopAppRegistryService");
  }

  async search(query) {
    const registry = await this.getAppRegistry();
    if (!registry) return [];

    const apps = await registry.getApps();
    const q = query.trim().toLowerCase();
    if (!q) return [];

    const results = [];

    for (const app of apps) {
      if (app.visible === false) continue;

      const name = (app.name || "").toLowerCase();
      const id = (app.id || "").toLowerCase();
      const category = (app.category || "").toLowerCase();
      const aliases = Array.isArray(app.aliases) ? app.aliases : [];

      let score = 0;
      let matchedAlias = null;

      if (name === q) {
        score = 600;
      } else if (name.startsWith(q)) {
        score = 450;
      } else {
        for (const alias of aliases) {
          const a = String(alias).toLowerCase().trim();
          if (a === q) {
            score = 580;
            matchedAlias = alias;
            break;
          } else if (a.startsWith(q)) {
            score = Math.max(score, 420);
            if (!matchedAlias) matchedAlias = alias;
          } else if (a.includes(q)) {
            score = Math.max(score, 240);
            if (!matchedAlias) matchedAlias = alias;
          }
        }

        if (score === 0) {
          if (name.includes(q)) score = 250;
          else if (id.includes(q)) score = 180;
          else if (category.includes(q)) score = 120;
        }
      }

      if (score > 0) {
        if (app.pinned) score += 40;

        const actions = [
          { id: "default", label: "Open Application", icon: "bi bi-play-fill" }
        ];

        // The Assistant's voice, from the launcher: its overlay panel, no window.
        if (app.id === ASSISTANT_APP_ID) actions.push({ ...VOICE_LAUNCH_ACTION });

        if (app.allowElevatedLaunch) {
          actions.push({ id: "elevated", label: "Run as Administrator", icon: "bi bi-shield-lock-fill", elevated: true });
        }

        // Add declared Freedesktop actions
        if (Array.isArray(app.actions)) {
          for (const act of app.actions) {
            actions.push({ id: `action:${act.id}`, label: act.name, icon: "bi bi-arrow-right-short" });
          }
        }

        const subtitle = matchedAlias && name !== q
          ? `${app.category ? `${app.category} • ` : ""}Matches alias: "${matchedAlias}"`
          : (app.category ? `${app.category} • ${app.id}` : app.id);

        results.push(
          this.createResult({
            id: app.id,
            title: app.name,
            subtitle,
            icon: `/assets/icons?name=${encodeURIComponent(app.icon || "app")}`,
            iconType: "url",
            category: "Applications",
            badge: app.provider ? app.provider.toUpperCase() : "APP",
            score,
            actions,
            payload: {
              appId: app.id,
              launchMode: app.launchMode,
              component: app.component,
              route: app.route
            }
          })
        );
      }
    }

    return results;
  }

  async execute(item, actionId = "default", context = {}) {
    const registry = await this.getAppRegistry();
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const appId = item.payload?.appId || item.rawId;

    if (actionId === VOICE_LAUNCH_ACTION.id && appId === ASSISTANT_APP_ID) {
      return registry.launchApp(appId, voiceLaunchOptions("launcher"));
    }

    if (actionId === "elevated") {
      return registry.launchApp(appId, { elevated: true, elevationToken: context.elevationToken });
    }

    if (actionId.startsWith("action:")) {
      const actId = actionId.slice("action:".length);
      const apps = await registry.getApps();
      const app = apps.find(a => a.id === appId);
      const actionObj = app?.actions?.find(a => a.id === actId);
      if (actionObj?.command) {
        const processService = await this.appServer.getService("OSProcessService");
        return processService.launchUserCommand(execCommand(actionObj.command));
      }
    }

    return registry.launchApp(appId, context);
  }
}
