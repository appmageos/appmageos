import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readdir, readFile } from "node:fs/promises";
import path from "path";
import os from "os";
import { APPLICATION_PACKAGES } from "../../client/core/application-packages.generated.js";
import { parseShortcuts, findShortcuts, groupShortcuts } from "../desktop/ShortcutList.js";
import { withTokenAliases } from "../creations/UiKitLint.js";
import { readFirstBootStatus } from "../helpers/first-boot-status.js";
import { available } from "../helpers/availability.js";


export default class OSConfigurationRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Settings"];

  @rpcMethod({ risk: "read", permission: "settings.read", loginScreen: true,
    description: "Get desktop and OS settings by category name. With withRevision, returns { settings, revision } for a guarded save.",
    schema: z.object({
      name: z.string(),
      withRevision: z.boolean().optional()
    })
  })
  async getSettings({ name, withRevision = false }, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return withRevision ? service.getSettingsWithRevision(name) : service.getSettings(name);
  }

  @rpcMethod({ destinations: { settings: "fetch", base: "none" }, permission: "settings.write",
    description: "Save desktop and OS settings by category name and broadcast to all connected surfaces. With expectedRevision (and base, the settings that were read), the save keeps other writers' changes and fails with SETTINGS_CONFLICT instead of overwriting a key they changed.",
    schema: z.object({
      name: z.string(),
      settings: z.any(),
      expectedRevision: z.string().max(64).optional(),
      base: z.record(z.string(), z.any()).optional()
    })
  })
  async saveSettings({ name, settings, expectedRevision, base }, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    if (expectedRevision === undefined) return service.saveSettings(name, settings);
    return service.saveSettings(name, settings, undefined, { expectedRevision, base });
  }

  @rpcMethod({ permission: "system-only", everyday: true, risk: "read",
    description: "The keyboard shortcuts as set now (read from the compositor's own config): what each does and its keys. about: words for what the user wants to do (\"quick settings\", \"full screen\", \"files\"); all shortcuts when nothing fits. Answer shortcut questions only from this. To show the person the whole list on screen, open the shortcut sheet instead: DesktopWindowRpc.triggerShortcut with action shortcuts.",
    schema: z.object({ about: z.string().max(200).optional(), grouped: z.boolean().optional() }).optional(),
    intents: ["what's the shortcut for", "keyboard shortcut", "which keys", "with the keyboard", "how do I open it with the keyboard", "tell me the keyboard shortcuts", "hotkey for"],
    example: { about: "quick settings" }
  })
  async listShortcuts({ about = "", grouped = false } = {}) {
    const service = await this.appServer.getService("OSConfigurationService");
    const ini = await readFile(service.getCurrentUserPath(".config", "wayfire.ini"), "utf8").catch(() => "");
    const all = parseShortcuts(ini);
    if (!all.length) return { ok: false, code: "NO_SHORTCUTS", error: "Could not read the keyboard shortcuts.", hint: "docs show guide:user/desktop/keyboard-and-shortcuts" };
    // The Super+/ cheat sheet: every shortcut, grouped by area, with a stable id per binding.
    // "How do I see all the shortcuts?": the answer is the sheet's own keys, not a list read out
    // (2026-12-06: the list went on a card and Super+/ was never said).
    const sheet = all.find((s) => s.id === "command:shortcuts")?.keys || null;
    const sheetHint = sheet ? { sheet, sheetHint: `${sheet} shows every shortcut on screen; DesktopWindowRpc.triggerShortcut {action: "shortcuts"} opens it now.` } : {};
    if (grouped) return { ok: true, areas: groupShortcuts(all), ...sheetHint };
    const { shortcuts, matched } = findShortcuts(all, about);
    return { ok: true, about: about || null, matched, shortcuts: shortcuts.map(({ does, keys }) => ({ does, keys })), ...(matched ? {} : sheetHint) };
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true,
    description: "Switch the desktop and apps between light and dark mode; confirms the saved theme.",
    schema: z.object({ mode: z.enum(["light", "dark"]) }),
    intents: ["dark mode", "light mode", "switch to dark mode", "make the screen darker", "change the theme"],
    example: { mode: "dark" },
    verifies: true
  })
  async setAppearanceTheme({ mode }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setAppearanceTheme(mode);
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true,
    description: "Change the desktop panel (the bar with the launcher, clock and dock): move it to top, bottom, left or right; auto-hide it; set its height; remove or add an applet (clock, workspaces, systemmonitor, tray ...). removeApplet dock removes the whole dock; to take one app off the dock use DesktopWindowRpc.setAppPinned. Read back as the panel shows it. panelId only when there are several (getPanels).",
    schema: z.object({
      panelId: z.string().max(64).optional(), position: z.enum(["top", "bottom", "left", "right"]).optional(), autoHide: z.boolean().optional(),
      height: z.number().int().min(24).max(80).optional(), removeApplet: z.string().max(64).optional(),
      addApplet: z.object({ id: z.string().max(64), area: z.enum(["left", "center", "right"]).optional() }).optional()
    }),
    intents: ["move the panel to the bottom", "hide the top bar automatically", "auto-hide the panel", "hide the clock", "make the panel smaller", "show the clock on the panel"],
    example: { position: "bottom" },
    verifies: true
  })
  async setPanel(change) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setPanel(change);
  }

  @rpcMethod({ risk: "read", returns: "own", permission: "system-only",
    description: "The desktop panels as shown now: id, position, auto-hide, height and applets (area:id).",
    schema: z.object({}).optional(),
    intents: ["where is the panel", "what is on the panel"]
  })
  async getPanels() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getPanels();
  }

  @rpcMethod({ returns: "own", permission: "settings.write", everyday: true,
    description: "Change one setting (appearance, desktop behaviour) by group and key, as the Settings app saves it, and read it back. The catalogue lists each one as setting:<group>.<key> with its allowed values.",
    schema: z.object({ group: z.string().min(1).max(64), key: z.string().min(1).max(64), value: z.union([z.string().max(400), z.number(), z.boolean()]) }),
    example: { group: "appearance", key: "reducedMotion", value: true },
    verifies: true
  })
  async setSetting({ group, key, value }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setSetting(group, key, value);
  }

  @rpcMethod({ risk: "read", permission: "system-only", everyday: true,
    description: "Recent settings changes, newest first: which setting, the value before and after, when, and who changed it (you or the Assistant). For 'what did you change' or before undoing one.",
    schema: z.object({ limit: z.number().int().min(1).max(50).optional(), by: z.enum(["you", "assistant"]).optional() }),
    intents: ["what did you change", "what did I change", "what changed recently", "recent settings changes", "show my recent changes", "what settings changed"],
    example: { limit: 5 }
  })
  async listSettingsChanges({ limit, by } = {}) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.listSettingsChanges({ limit, by });
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, risk: "local-write",
    description: "Undo a settings change: with no id the latest one not yet undone ('undo that'; called again, the one before it), count for several ('undo both': count 2), or one from listSettingsChanges by id. redo: true puts back what the last undo took away. Puts the values back, reads them back, and reports what it restored.",
    schema: z.object({ id: z.string().regex(/^[0-9a-f]{8}$/u).optional(), redo: z.boolean().optional(), count: z.number().int().min(1).max(20).optional() }),
    intents: ["undo that", "undo the last change", "put it back", "put it back the way it was", "change it back", "revert that", "undo what you just did", "go back to how it was", "redo that",
      // 2026-12-07 run 160108, g.undo2.notifications.groupByApp: "cancel that change" ranked calendar delete.
      "cancel that change", "take that back", "reverse that", "scrap that change"],
    example: {},
    verifies: true
  })
  async undoSettingsChange({ id, redo, count } = {}) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.undoSettingsChange({ id, redo, count });
  }

  @rpcMethod({ risk: "read", returns: "own", permission: "settings.read",
    description: "One setting's current value, label and allowed values (setting:<group>.<key> in the catalogue).",
    schema: z.object({ group: z.string().min(1).max(64), key: z.string().min(1).max(64) })
  })
  async getSetting({ group, key }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getSetting(group, key);
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true,
    description: "Change the desktop style (theme): give its name or the system it should look like, e.g. mac, windows, ubuntu. Confirms the saved style. A style still in App Center must be installed first (the reply says so).",
    schema: z.object({ style: z.string().min(1) }),
    intents: ["make it look like a mac", "windows style desktop", "ubuntu look", "change the desktop style", "switch theme to", "back to the normal look", "the default AppMage look", "switch the desktop layout", "default desktop layout", "go back to the default layout"],
    example: { style: "ubuntu" },
    verifies: true
  })
  async setDesktopStyle({ style }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setDesktopStyle(style);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The current desktop style (theme), what it looks like, and every style there is (installed or in App Center).",
    schema: z.object({}).optional(),
    intents: ["which desktop style is on", "what themes are there", "list desktop styles"]
  })
  async getDesktopStyle() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getDesktopStyle();
  }

  @rpcMethod({ risk: "read", returns: "own", permission: "system-basics",
    description: "Whether the desktop is in light or dark mode.",
    schema: z.object({}).optional(),
    intents: ["is it dark mode", "which theme is on"]
  })
  async getAppearanceTheme() {
    const service = await this.appServer.getService("OSConfigurationService");
    return { theme: (await service.getSettings("appearance") || {}).theme || "light" };
  }

  @rpcMethod({ permission: "system-basics", risk: "read", agent: false,
    description: "The current look as CSS variables (--os-*) for light or dark: what an installed app's page applies so it follows the person's theme, accent, fonts and text size (the app SDK does this).",
    schema: z.object({ mode: z.enum(["light", "dark"]).optional() }).optional(),
  })
  async getThemeTokens(input = {}) {
    const config = await this.appServer.getService("OSConfigurationService");
    const appearance = await config.getSettings("appearance").catch(() => ({})) || {};
    const mode = input?.mode || (appearance.theme === "dark" ? "dark" : "light");
    const theme = await (await this.appServer.getService("ThemeService")).getTheme(appearance.themeId || "default").catch(() => null);
    const tokens = {};
    for (const [name, value] of Object.entries(theme?.tokens?.[mode] || {})) {
      if (/^--[\w-]{1,80}$/u.test(name) && typeof value === "string" && value.length <= 400 && !/[;{}<>]|url\(/iu.test(value)) tokens[name] = value;
    }
    if (appearance.accent && /^#[0-9a-f]{3,8}$/iu.test(appearance.accent)) tokens["--os-accent-default"] = appearance.accent;
    return { mode, themeId: theme?.id || appearance.themeId || "default", tokens: withTokenAliases(tokens) };
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Get greeter/login screen configuration settings.",
    schema: z.object({}).optional()
  })
  async getGreeterSettings(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getGreeterSettings(context);
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Whether this computer's first-boot setup failed, for the login screen: { state: \"ok\" } or { state: \"failed\", source: \"firstboot\" | \"provisioning\", code }. Codes only, no details.",
    schema: z.object({}).optional()
  })
  async getFirstBootStatus() {
    return readFirstBootStatus();
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Get list of regular Unix login users on the system.",
    schema: z.object({}).optional()
  })
  async getLoginUsers(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getLoginUsers();
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,description:"Every user account on this computer (people, not system accounts): username, display name, uid, administrator or not, its home folder (homeStorage), and canResetWithRecoveryKey: whether the login screen offers Forgot password with this computer's recovery key (administrators on an encrypted computer).",schema:z.object({}).optional()})
  async getLoginUserRecords(){const service=await this.appServer.getService("OSConfigurationService");return service.getLoginUserRecords();}

  @rpcMethod({ permission: "system-only", loginScreen: true,
    description: "Record the last logged in username on disk for greeter pre-selection.",
    schema: z.object({
      username: z.string()
    })
  })
  async recordLastLoginUser({ username }, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.recordLastLoginUser(username);
  }

  @rpcMethod({ destinations: { settings: "fetch" }, permission: "system-only", loginScreen: true,
    description: "Save greeter/login screen configuration settings (Admin only).",
    schema: z.object({
      settings: z.any()
    })
  })
  async saveGreeterSettings({ settings }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    const service = await this.appServer.getService("OSConfigurationService");
    return service.saveGreeterSettings(settings, context);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "After Keep in Settings > Display: remember the scale each screen has now for this computer's sign-in screen.",
    schema: z.object({}).optional()
  })
  async rememberSignInScale() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.rememberSignInScale();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get current connected displays information.",
    schema: z.object({}).optional()
  })
  async getDisplays(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getDisplays();
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The desktop page reports that monitors were plugged in, removed or resized: applies the arrangement remembered for them.",
    schema: z.object({}).optional()
  })
  async displaysChanged(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.displaysChanged();
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, evidence: "result",
    description: "Play a synthetic spatial sound test tone on the server side using pw-play.",
    schema: z.object({
      channel: z.enum(["left", "right"])
    })
  })
  async testSpeaker({ channel }, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.testSpeaker(channel);
  }

  @rpcMethod({ permission: "system-only",
    description: "Start server-side microphone monitoring and broadcast levels.",
    schema: z.object({}).optional()
  })
  async startMicMonitoring(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.startMicMonitoring();
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop server-side microphone monitoring.",
    schema: z.object({}).optional()
  })
  async stopMicMonitoring(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.stopMicMonitoring();
  }


  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get default and available audio sink/source configuration.",
    schema: z.object({}).optional()
  })
  async getAudioState(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getAudioState();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the person's keyboard layout and variant (else the system's) and every layout of the system's XKB registry with its variants, named in the given language (default: the person's).",
    schema: z.object({ language: z.string().regex(/^[a-z]{2,3}([_-][A-Za-z]{2})?$/u).optional() }).optional()
  })
  async getKeyboardState(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getKeyboardState({ language: params?.language });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get mouse and touchpad input device configurations.",
    schema: z.object({}).optional()
  })
  async getInputDevicesState(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getInputDevicesState();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Scan and return metadata for all dynamic settings panels.",
    schema: z.object({})
  })
  async getSettingsPanels(params, context) {
    const entry = APPLICATION_PACKAGES.find(app => app.id === "org.appmage.Settings")?.entrypoints.find(entry => entry.name === "main");
    const prefix = "subsystems/web-runtime/";
    if (!entry?.componentSource?.startsWith(prefix)) throw new Error("Settings package entrypoint is not installed");
    const clientDir = path.resolve(this.appServer.getAppCodeRoot(), "../../..", path.dirname(entry.componentSource.slice(prefix.length)), "panels");
    const panels = [];
    try {
      const rawFiles = await readdir(clientDir);
      const files = rawFiles.filter(f => f.endsWith(".js"));
      for (const file of files) {
        const filePath = path.join(clientDir, file);
        try {
          const content = await readFile(filePath, "utf8");
          const idMatch = content.match(/static\s+id\s*=\s*["']([^"']+)["']/);
          const labelMatch = content.match(/static\s+label\s*=\s*["']([^"']+)["']/);
          const iconMatch = content.match(/static\s+icon\s*=\s*["']([^"']+)["']/);
          const posMatch = content.match(/static\s+position\s*=\s*(\d+)/);
          const adminMatch = content.match(/static\s+adminOnly\s*=\s*(true|false)/);
          const immediateMatch = content.match(/static\s+immediate\s*=\s*(true|false)/);
          // Search aliases for the sidebar filter (e.g. the AppMage Account panel's old "pro account").
          const keywordsMatch = content.match(/static\s+keywords\s*=\s*\[([^\]]*)\]/);
          const keywords = keywordsMatch ? [...keywordsMatch[1].matchAll(/["']([^"']+)["']/g)].map(m => m[1]) : [];
          // What the panel needs (availability conditions); the resolver's answer greys it.
          const requiresMatch = content.match(/static\s+requires\s*=\s*\[([^\]]*)\]/);
          const requires = requiresMatch ? [...requiresMatch[1].matchAll(/["']([^"']+)["']/g)].map(m => m[1]) : [];

          if (idMatch && labelMatch) {
            panels.push({
              id: idMatch[1],
              label: labelMatch[1],
              icon: iconMatch ? iconMatch[1] : "bi bi-gear-fill",
              position: posMatch ? parseInt(posMatch[1], 10) : 99,
              adminOnly: adminMatch ? adminMatch[1] === "true" : false,
              immediate: immediateMatch ? immediateMatch[1] === "true" : false,
              ...(keywords.length ? { keywords } : {}),
              ...(requires.length ? { requires, availability: await available(requires) } : {}),
              fileName: file
            });
          }
        } catch (err) {
          this.log.warn(`Failed to parse settings panel file ${filePath}: ${err.message}`);
        }
      }
    } catch {}
    return panels.sort((a, b) => a.position - b.position);
  }
}
