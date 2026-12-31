import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readdir, readFile } from "node:fs/promises";
import path from "path";
import os from "os";
import { APPLICATION_PACKAGES } from "../../client/core/application-packages.generated.js";
import { parseShortcuts, findShortcuts, groupShortcuts } from "../desktop/ShortcutList.js";
import { withTokenAliases } from "../creations/UiKitLint.js";
import { readFirstBootStatus } from "../helpers/first-boot-status.js";
import { available } from "../helpers/availability.js";
import { humanOnlyError } from "../helpers/agent-actor.js";
import { byHand } from "../desktop/DisplayTrial.js";


/** A language code as the pages send it ("ta", "pt_BR"). */
const LANGUAGE = z.string().regex(/^[a-z]{2,3}([_-][A-Za-z]{2})?$/u);

/** The connections whose end stops the microphone test they started. */
const micWatchers = new Set();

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
    const all = parseShortcuts(ini, await service.keyboardLetters());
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

  @rpcMethod({ risk: "read", returns: "own", permission: "system-only",
    description: "The global shortcuts a person can change, with their keys now, and every key binding of the desktop. For setting one: setShortcut.",
    schema: z.object({}).optional()
  })
  async getGlobalShortcuts() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.helpers.KeyboardShortcuts.getShortcuts();
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, risk: "local-write",
    description: "Give a global keyboard shortcut other keys; it works at once. id: terminal, files, launcher, lock, screenshot, close_window, snap_left ... (getGlobalShortcuts lists them). keys: \"Super + Shift + E\"; null puts the shipped keys back. Refuses keys that something else uses and names it.",
    schema: z.object({ id: z.string().min(1).max(64), keys: z.string().max(100).nullable() }),
    intents: ["change the shortcut for", "set a keyboard shortcut", "open files with other keys", "make super j open the terminal", "change a hotkey"],
    example: { id: "files", keys: "Super + J" },
    verifies: true
  })
  async setShortcut({ id, keys }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.helpers.KeyboardShortcuts.setShortcut({ id, keys });
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write",
    description: "Put every global keyboard shortcut back on the keys the system ships.",
    schema: z.object({}).optional(),
    intents: ["reset all keyboard shortcuts"],
    verifies: true
  })
  async resetShortcuts() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.helpers.KeyboardShortcuts.resetShortcuts();
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true,
    description: "Switch the desktop and apps between light and dark mode; confirms the saved theme.",
    schema: z.object({ mode: z.enum(["light", "dark"]) }),
    intents: ["dark mode", "light mode", "turn on dark mode", "switch to dark mode", "make the screen darker", "change the theme"],
    example: { mode: "dark" },
    verifies: true
  })
  async setAppearanceTheme({ mode }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setAppearanceTheme(mode);
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true,
    description: "Change the desktop panel (the bar with the launcher, clock and dock): move it to top, bottom, left or right; auto-hide it; set its height; remove or add an applet (clock, workspaces, systemmonitor, tray ...). removeApplet dock removes the whole dock; to take one app off the dock use DesktopWindowRpc.setAppPinned. Read back as the panel shows it. panelId only when there are several (getPanels). monitor: change only that display's panels, which then are its own.",
    schema: z.object({
      monitor: z.string().min(1).max(64).optional(),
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

  @rpcMethod({ permission: "system-only", everyday: true,
    description: "Choose the panels of another display than the main one: the same as the main display's, none, or its own (a copy to change with setPanel and its monitor). dockWindows: the dock on that display lists the windows of all displays, or only of that one. Display names: getPanels.",
    schema: z.object({
      monitor: z.string().min(1).max(64), panels: z.enum(["same", "none", "own"]).optional(), dockWindows: z.enum(["all", "monitor"]).optional()
    }).refine((v) => v.panels !== undefined || v.dockWindows !== undefined, "panels or dockWindows is needed"),
    intents: ["remove the panel from the second monitor", "show the panel on both monitors", "no dock on the external display", "only show this monitor's windows in the dock"],
    example: { monitor: "HDMI-A-1", panels: "none" },
    verifies: true
  })
  async setMonitorPanels(change) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setMonitorPanels(change);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The connected displays: name, description, on or off, which is the main one, resolution, refresh rate, scale, rotation, position, what each mirrors, and the resolutions it offers.",
    schema: z.object({}).optional(),
    intents: ["which monitors are connected", "what resolution is my screen", "which is the main monitor", "how are my screens arranged"]
  })
  async getMonitors() {
    return (await this.appServer.getService("OSConfigurationService")).getMonitors();
  }

  @rpcMethod({ permission: "system-only", everyday: true, check: "OSConfigurationRpc.getMonitors",
    description: "Change one display (monitor: main, second, laptop, external, left, right, or its name): on or off, side of another one (side left, right, above or below; of: that other display), resolution (as 1920x1080, 1440p, 4k or highest; window: in a virtual machine, always the size of its window), refresh in Hz, scale (1.25 is 125%), rotation in degrees, main (panel, dock and icons there), or mirror (show the picture of that display). Refused with the reason when the graphics card cannot show it. The person is asked on the screen to keep it, and without a yes it goes back after 15 seconds. All displays at once: setDisplayMode. Windows: DesktopWindowRpc.placeWindow. Panels: setMonitorPanels.",
    schema: z.object({
      monitor: z.string().min(1).max(256), on: z.boolean().optional(), side: z.enum(["left", "right", "above", "below"]).optional(), of: z.string().min(1).max(256).optional(),
      resolution: z.string().min(2).max(32).optional(), refresh: z.number().min(20).max(1000).optional(), scale: z.number().min(0.5).max(4).optional(),
      rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(), main: z.literal(true).optional(), mirror: z.string().min(1).max(256).optional()
    }).strict().refine((v) => Object.keys(v).some((key) => !["monitor", "of"].includes(key)), "say what to change")
      .refine((v) => !v.of || v.side, "of needs side").refine((v) => !v.mirror || (!v.side && !v.main && v.on !== false), "a display that mirrors has no place of its own"),
    intents: ["put the second monitor on the left", "the monitor is above the laptop", "turn off the external monitor", "make the big screen the main one", "set the monitor to 1440p", "set the screen to 144 hz", "rotate the second screen", "make everything bigger on the second screen", "mirror the laptop on the projector"],
    example: { monitor: "second", side: "left", of: "main" },
    verifies: true
  })
  async setMonitor(change) {
    return (await this.appServer.getService("OSConfigurationService")).setMonitor(change);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The picture of each connected display: brightness of an external one, night light, variable refresh rate, 10-bit colour; what it can do and what is on. The laptop's own brightness: getSystemControls.",
    schema: z.object({ monitor: z.string().min(1).max(64).optional() }).optional(),
    intents: ["how bright is the external monitor", "does my monitor have variable refresh rate", "can my monitor show 10-bit colour"]
  })
  async getMonitorPicture(params) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getMonitorPicture(params || {});
  }

  @rpcMethod({ permission: "system-only", everyday: true,
    description: "Change the picture of one display: brightness of an external one (0-100), nightLight on that display (night light itself is switched on with controls), vrr (variable refresh rate), tenBit (10-bit colour, experimental). Display names: getMonitorPicture.",
    schema: z.object({
      monitor: z.string().min(1).max(64), brightness: z.number().int().min(0).max(100).optional(), nightLight: z.boolean().optional(),
      vrr: z.boolean().optional(), tenBit: z.boolean().optional()
    }).refine((v) => ["brightness", "nightLight", "vrr", "tenBit"].some((key) => v[key] !== undefined), "brightness, nightLight, vrr or tenBit is needed"),
    intents: ["dim the external monitor", "make the second monitor brighter", "no night light on the second monitor", "turn on variable refresh rate"],
    example: { monitor: "HDMI-A-1", brightness: 60 },
    verifies: true
  })
  async setMonitorPicture(change) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setMonitorPicture(change);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "How the connected displays are used together: first (laptop or main display only), mirror (same picture), extend (one desktop across all) or second (the other displays only); null for a mixture. Also whether presentation mode is on.",
    schema: z.object({}).optional(),
    intents: ["is my screen mirrored", "is presentation mode on"]
  })
  async getDisplayMode() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getDisplayMode();
  }

  @rpcMethod({ permission: "system-only", everyday: true,
    description: "Use the connected displays as: first (laptop or main display only), mirror (same picture on all), extend (one desktop across all) or second (the other displays only). Remembered for these displays, once the person says on the screen to keep it; without a yes it goes back after 15 seconds.",
    schema: z.object({ mode: z.enum(["first", "mirror", "extend", "second"]) }).strict(),
    intents: ["mirror my screen to the projector", "duplicate the display", "extend the desktop", "show only on the external monitor", "turn off the laptop screen and use the monitor"],
    example: { mode: "mirror" },
    verifies: true
  })
  async setDisplayMode({ mode }) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.setDisplayMode(mode);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The desktop takes the question whether a display change of the Assistant stays (event display-trial:ask); one surface shows it. seconds: until it goes back by itself.",
    schema: z.object({ requestId: z.string().min(1).max(64) }).strict(),
  })
  async claimDisplayQuestion({ requestId }) {
    return (await this.appServer.getService("OSConfigurationService")).displayTrial.claim(requestId);
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The person's answer to that question: keep the display change, or put back what was there before.",
    schema: z.object({ requestId: z.string().min(1).max(64), keep: z.boolean() }).strict(),
  })
  async answerDisplayQuestion({ requestId, keep }) {
    if (!byHand()) throw humanOnlyError("Keep these display settings?");
    return (await this.appServer.getService("OSConfigurationService")).answerDisplayQuestion({ requestId, keep });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The desktop panels as shown now: id, position, auto-hide, height and applets (area:id). With several displays also what each one shows.",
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
    description: "Recent settings changes, newest first: which setting, the value before and after, when, and who changed it (you, the Assistant, an automation or an app). For 'what did you change' or before undoing one.",
    schema: z.object({ limit: z.number().int().min(1).max(50).optional(), by: z.enum(["you", "assistant", "automation", "app"]).optional() }),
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

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,description:"Every user account on this computer (people, not system accounts): username, display name, uid, administrator or not, its home folder (homeStorage), and canResetWithRecoveryKey: whether the login screen offers Forgot password with this computer's recovery key (administrators on an encrypted computer).",
    intents: ["who can sign in to this computer", "which user accounts are on this computer"],schema:z.object({}).optional()})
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

  @rpcMethod({ permission: "system-only", agent: false, closed: "inner", risk: "local-write",
    description: "After Keep in Settings > Display: remember the scale each screen has now for this computer's sign-in screen.",
    schema: z.object({}).optional()
  })
  async rememberSignInScale() {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.rememberSignInScale();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    intents: ["which monitors are connected", "is my second monitor connected"],
    description: "Get current connected displays information.",
    schema: z.object({}).optional()
  })
  async getDisplays(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    return service.getDisplays({ strict: true });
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
    description: "Start the microphone test of Settings > Sound: records and publishes how loud it is until stopMicMonitoring, or until the window that asked closes.",
    schema: z.object({}).optional()
  })
  async startMicMonitoring(params, context) {
    const service = await this.appServer.getService("OSConfigurationService");
    const owner = this.socket?.id || null;
    const started = await service.startMicMonitoring(owner);
    // A closed window can't stop it any more, and the microphone would stay open. Watched once per connection.
    if (owner && !micWatchers.has(owner)) {
      micWatchers.add(owner);
      this.socket.on("disconnect", () => {
        micWatchers.delete(owner);
        service.stopMicMonitoring(owner).catch((error) => this.log.warn("Microphone test not stopped", { error: error?.message }));
      });
    }
    return started;
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop the microphone test of Settings > Sound.",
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

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "The keyboard layouts that can be typed with now and which one is active: { layouts: [{ name, short, layout, variant, latin }], index }. No layouts when the compositor cannot say.",
    schema: z.object({ language: LANGUAGE.optional() }).optional(),
    intents: ["which keyboard layout is on", "what language am I typing in"]
  })
  async getActiveKeyboard(params) {
    return (await this.appServer.getService("OSConfigurationService")).getActiveKeyboard({ language: params?.language });
  }

  @rpcMethod({ permission: "system-only", loginScreen: true, risk: "local-write",
    description: "Change which of the person's keyboard layouts is active, like the switch key: index in getActiveKeyboard's list, layout (its code or name), next, or latin (the one that types a-z).",
    schema: z.object({ index: z.number().int().min(0).max(3).optional(), layout: z.string().min(1).max(80).optional(), next: z.literal(true).optional(), latin: z.literal(true).optional(), language: LANGUAGE.optional() })
      .refine((value) => [value.index, value.layout, value.next, value.latin].filter((entry) => entry !== undefined).length === 1, "one of index, layout, next or latin")
  })
  async switchKeyboardLayout(params) {
    return (await this.appServer.getService("OSConfigurationService")).switchKeyboardLayout(params);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write",
    description: "Set the person's keyboard layouts (1 to 4, the first is active after sign-in) and the key that switches between them. English (US) is added when none of them types a-z. Returns the layouts as saved.",
    schema: z.object({ layouts: z.array(z.object({ layout: z.string().max(40), variant: z.string().max(40).optional() })).min(1).max(4), switchKey: z.enum(["super-space", "alt-shift", "ctrl-shift", "caps-lock"]).optional() })
  })
  async setKeyboardLayouts(params) {
    return (await this.appServer.getService("OSConfigurationService")).setKeyboardLayouts(params);
  }

  @rpcMethod({ permission: "system-only", loginScreen: true, agent: false, risk: "local-write",
    description: "Login screen: type with this keyboard layout until somebody signs in, also when it is not one of the computer's.",
    schema: z.object({ layout: z.string().max(40), variant: z.string().max(40).optional(), language: LANGUAGE.optional() })
  })
  async useLoginKeyboard(params) {
    return (await this.appServer.getService("OSConfigurationService")).useLoginKeyboard(params);
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Get the person's keyboard layouts, first one as layout and variant (else the system's), the switch key, and every layout of the system's XKB registry with its variants, named in the given language (default: the person's).",
    schema: z.object({ language: LANGUAGE.optional() }).optional()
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
