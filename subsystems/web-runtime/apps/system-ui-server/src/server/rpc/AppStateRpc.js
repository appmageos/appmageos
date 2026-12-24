// Apps keep their own settings and view state between openings (Calculator's mode and
// history tape, a view choice). Apps only declare their keys; app-shell/AppViewState.js calls
// these. Settings > Windows and snapping > "Apps remember their settings" (desktop-behavior
// rememberAppState) turns it off: reads return nothing, writes are skipped.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readAppState, writeAppState, clearAppState } from "../helpers/app-state-store.js";
import { appByName } from "../desktop/AppNames.js";

const appId = z.string().min(1).max(128);

export default class AppStateRpc extends BaseRpc {
  async _configDir() {
    return (await this.appServer.getService("OSConfigurationService")).getCurrentUserConfigDir();
  }

  async _enabled() {
    const config = await this.appServer.getService("OSConfigurationService");
    const behavior = (await config.getSettings("desktop-behavior").catch(() => null)) || {};
    return behavior.rememberAppState !== false;
  }

  @rpcMethod({ permission: "own-data", agent: false, risk: "read",
    description: "An app's remembered settings and view state (what it declared), and whether apps remember their state at all.",
    schema: z.object({ appId })
  })
  async getAppState({ appId: id }) {
    const enabled = await this._enabled();
    return { ok: true, enabled, state: enabled ? await readAppState(await this._configDir(), id) : {} };
  }

  @rpcMethod({ destinations: { state: "none" }, permission: "own-data", agent: false, risk: "local-write",
    description: "Save an app's settings and view state (replaces what was saved; at most 256 KB).",
    schema: z.object({ appId, state: z.record(z.string().max(128), z.any()) })
  })
  async setAppState({ appId: id, state }) {
    if (!(await this._enabled())) return { ok: true, skipped: true, reason: "Apps don't remember their state (Settings > Windows and snapping)." };
    return writeAppState(await this._configDir(), id, state);
  }

  @rpcMethod({ permission: "own-data", risk: "local-write", verifies: true, everyday: true,
    description: "Make an app forget how it was used: the settings and view it remembered (its mode, open panels, history it kept, where you were in it), so it opens as new. Named by the app (\"calculator\", org.appmage.Calculator). Not where its window goes (that is DesktopWindowRpc.forgetWindowPlace).",
    intents: ["reset the calculator to how it was at first", "make the app forget how I left it", "reset an app's remembered settings", "start the app fresh next time",
      // 2026-12-07 run 170113, g.state2.forget.* / g.today.state.forget-media: window places were forgotten instead.
      "make files forget how I last used it", "make the media player forget where I was", "clear what the calculator remembers about how I used it", "forget how I used the text editor"],
    example: { app: "calculator" },
    schema: z.object({ app: z.string().min(1).max(256) })
  })
  async clearAppState({ app }) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const apps = await registry.getApps().catch(() => []);
    const id = appByName(apps, app)?.id || app;
    const done = await clearAppState(await this._configDir(), id);
    const after = await readAppState(await this._configDir(), id);
    return { ...done, verified: Object.keys(after).length === 0, note: "Takes effect the next time the app opens." };
  }
}
