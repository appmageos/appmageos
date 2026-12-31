import { SLOTS, normalizePlacement } from "../desktop/WindowSlots.js";
import { ANCHORS } from "../desktop/anchors.js";
import { frontWindow } from "../ai/catalogue/ScreenContext.js";
import { workspaceTarget } from "../desktop/WindowActions.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { trayControlRequest } from "../helpers/tray-control.js";
import { listCaptureSources } from "../helpers/capture-sources.js";
import { showHowPayload, viewForApp, overlayRectOf } from "../helpers/assistant-actions.js";
import { loadSettingsSchema } from "../helpers/os-config/SettingsSchema.js";
import { TOUR_APP_ID, TOUR_VERSION, TOUR_STEPS, TOUR_CHIPS, tourStepPayload, shouldAutoStart, startIndex, tourStatus, shownIndex } from "../desktop/WelcomeTour.js";
import { serverText } from "../desktop/serverText.js";
import { readAppState, writeAppState } from "../helpers/app-state-store.js";
import { workspaceOutput, workspacesFor } from "../../client/core/MonitorWorkspaces.js";
import { FrozenWindows } from "../desktop/FrozenWindows.js";
import { available } from "../helpers/availability.js";

/** One window exactly, for a control that shows it (the window menu). Everybody else names the app. */
const EXACT_WINDOW = {
  windowId: z.string().min(1).max(256).optional().describe("exactly this window (an id of listWindows) instead of the app's"),
  expectedIncarnation: z.string().min(1).max(128).optional().describe("with windowId: its nativeIncarnation; another window under that id is refused")
};

const MIRROR_RECT = z.object({ x: z.number(), y: z.number(), width: z.number().min(8).max(4096), height: z.number().min(8).max(4096) });

/**
 * The compositor view for a window. Windows with identical titles are told apart by creation order: `index` is the
 * window's rank among same-titled windows of the app, `appIndex` among all of them (both by the shell's creation
 * sequence); Wayfire view ids only grow, so sorting views by id puts them in the same order.
 */
/**
 * The active output's workspaces. The compositor lists every output's; counted together, a second monitor's
 * workspaces read as more workspaces. Without activeOutput (an older plugin): the first output's.
 */
export function activeOutputTargets(state) {
  return workspacesFor(state);
}

/**
 * The answer to a mirror request. The compositor refuses with {error} (a window that unmapped meanwhile, a rect
 * off the output): that is a failure, or the caller treats an empty spot as a live picture (2026-12-16).
 */
export function mirrorOutcome(base, result) {
  if (result?.error) return { success: false, code: "COMPOSITOR_REFUSED", error: String(result.error), ...base };
  return { success: true, ...base, ...(result || {}) };
}

export function matchCompositorView(views, { viewId, appId, title, index = 0, appIndex = index }) {
  if (Number.isInteger(viewId)) return views.find(v => v.id === viewId) || null;
  views = [...views].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  // In-shell app windows all carry the shell's app id and end their title with " - <appId>".
  const ofApp = views.filter(v => !appId || v.appId === appId || v.appId?.toLowerCase() === appId.toLowerCase()
    || (typeof v.title === "string" && v.title.endsWith(` - ${appId}`)));
  const exact = title ? ofApp.filter(v => v.title === title || v.title?.startsWith(`${title} |`)) : [];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact[Math.min(index, exact.length - 1)];
  return ofApp[Math.min(appIndex, ofApp.length - 1)] || null;
}



export default class DesktopWindowRpc extends BaseRpc {
  static agentScope = "global";
  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, check: "DesktopWindowRpc.listWindows", intents: ["show the desktop", "minimize everything", "hide all windows"], 
    description: "Show the desktop (minimize every window) with show: true, or bring those windows back with show: false; without show it toggles. Answers showingDesktop and verified, read back from the windows.",
    schema: z.object({ show: z.boolean().optional() }).optional()
  })
  async toggleShowDesktop(params = {}) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.toggleShowDesktop({ show: params?.show });
  }

  @rpcMethod({ permission: "system-only", everyday: true, risk: "read",
    description: "Show the person how to do something without doing it (show me how, where is, how do I): a caption on screen with optional numbered steps, outlining an app's window (app), a setting's row when Settings is open on it (setting: group.key), a panel or dock control (control: launcher, agenttrigger, quicksettings, dock:<appId>), or a spot on the screen (rect). Changes nothing; then do the task only if they ask you to.",
    schema: z.object({
      caption: z.string().min(1).max(240),
      steps: z.array(z.string().min(1).max(160)).max(8).optional(),
      app: z.string().min(1).max(256).optional(),
      setting: z.string().min(3).max(130).optional(),
      rect: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).optional(),
      control: z.string().min(2).max(160).optional().describe("A panel or dock control to outline: an applet id (launcher, agenttrigger, quicksettings, workspaces, clock, tray), dock:<appId>, or dock:apps")
    }),
    intents: ["show me how", "show me how to do it", "how do I do that myself", "where do I find that setting", "point to where it is", "walk me through it", "teach me how", "where is it on the screen", "don't do it, just show me"],
    example: { caption: "Open Settings, then Appearance, and turn on Reduce motion.", steps: ["Open Settings", "Choose Appearance", "Turn on Reduce motion"], setting: "appearance.reducedMotion" }
  })
  async showMeHow({ caption, steps, app, setting, rect, control }) {
    const compositor = app ? await this.appServer.getService("AppMageCompositorService").catch(() => null) : null;
    const views = compositor ? await compositor.listViews().catch(() => []) : [];
    const schema = setting ? await loadSettingsSchema().catch(() => null) : null;
    const { payload, notes } = showHowPayload({ caption, steps, app, setting, rect, control }, { schema, views });
    // In the overlay's own coordinates (it covers the workarea, not the whole output).
    if (payload.window) payload.window = { app: payload.window.app, ...(await overlayRectOf(compositor, viewForApp(views, app))) };
    this.appServer.io?.emit("assistant:show-how", payload);
    return { ok: true, shown: true, changed: false, caption: payload.caption, ...(payload.steps.length ? { steps: payload.steps.length } : {}),
      ...(payload.window ? { outlined: payload.window.app } : {}), ...(payload.setting ? { setting: `${payload.setting.group}.${payload.setting.key}` } : {}),
      ...(notes.length ? { notes } : {}), note: "Shown on screen only; nothing was changed." };
  }

  // --- The welcome tour ("show me around"), built on the show-me-how card ---------

  async _tourConfigDir() {
    return (await this.appServer.getService("OSConfigurationService")).getCurrentUserConfigDir();
  }

  async _tourState() {
    return readAppState(await this._tourConfigDir(), TOUR_APP_ID).catch(() => ({}));
  }

  async _saveTourState(patch) {
    const dir = await this._tourConfigDir();
    const state = await readAppState(dir, TOUR_APP_ID).catch(() => ({}));
    const next = { ...state, ...patch };
    await writeAppState(dir, TOUR_APP_ID, next);
    return next;
  }

  /**
   * What decides the person's own tour: the wake word's saved setting, whether the Assistant can use voice
   * (AssistantReadiness, first-run spec §3: the one readiness signal, never a check of our own) and whether
   * a microphone is there and unmuted. Anything unreadable is left unknown, which leaves the wake-word step out.
   */
  async _tourContext() {
    const ai = await this.appServer.getService("AIAgentService").catch(() => null);
    const settings = await Promise.resolve(ai?.settingsStore?.read?.()).catch(() => null);
    const wakeEnabled = typeof settings?.wakeWord?.enabled === "boolean" ? settings.wakeWord.enabled : (settings ? false : null);
    const readiness = await Promise.resolve(ai?.backendManager?.getReadiness?.()).catch(() => null);
    const config = await this.appServer.getService("OSConfigurationService").catch(() => null);
    const audio = await Promise.resolve(config?.helpers?.Audio?.getAudioState?.()).catch(() => null);
    const mic = !audio ? "ok" : !(audio.sources || []).length ? "missing" : audio.inputMuted ? "muted" : "ok";
    const action = readiness?.voiceAction || readiness?.action || null;
    const voiceWhy = action === "account-sign-in" ? "sign-in"
      : action === "network-settings" || action === "network-sign-in" || readiness?.reason === "offline" ? "offline" : "unavailable";
    return { wakeEnabled, voiceReady: readiness ? Boolean(readiness.voice) : null, voiceWhy, mic };
  }

  /** Show one step and remember it, so a tour left open by a logout resumes there. direction: -1 for Back. */
  async _showTourStep(index, direction = 1) {
    const ctx = await this._tourContext().catch(() => ({}));
    const payload = tourStepPayload(shownIndex(index, direction, ctx), ctx);
    await this._saveTourState({ inProgress: true, step: payload.tour.index, stepVersion: TOUR_VERSION }).catch((error) => this.log.warn("Welcome tour: step not saved", { error: error?.message }));
    this.appServer.io?.emit("assistant:show-how", payload);
    return payload;
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", everyday: true, risk: "read",
    description: "Start the short welcome tour of the desktop, hosted by Spark (the desktop avatar): launcher and search, dock and tray, Quick Settings, the Assistant, turning on the wake word (only when it is off and voice works), Settings and the AppMage Account, App Center. A card on screen with Next, Back and Skip and an arrow to each real control; clicking the control moves on. Changes nothing. resume: true continues an unfinished tour where it stopped. auto: true only starts it when this user has not seen it and nobody is connected remotely (used after the first login).",
    schema: z.object({ auto: z.boolean().optional(), resume: z.boolean().optional() }).optional(),
    intents: ["show me the welcome tour", "start the welcome tour", "show me around", "give me a tour", "take the tour again", "continue the tour", "show me the basics", "I'm new here, how does this work", "how do I use this computer"],
    example: {}
  })
  async startWelcomeTour({ auto = false, resume = false } = {}) {
    const state = await this._tourState();
    let index = startIndex(state, { resume });
    if (auto) {
      const remote = await Promise.resolve(this.appServer.getService("RemoteSessionService")).then((r) => r?.listActive?.() || []).catch(() => []);
      // The tour is for the installed system's first login; the resolver knows the install drive.
      const liveMedium = !(await available("feature:welcomeTour")).available;
      const decision = shouldAutoStart({ state, remoteSessions: remote, liveMedium });
      if (!decision.start) return { ok: true, shown: false, reason: decision.reason };
      index = decision.index;
    }
    const payload = await this._showTourStep(index);
    return { ok: true, shown: true, changed: false, step: payload.tour.position + 1, steps: payload.tour.count, note: "The tour is on screen; the person moves through it with Next, Back and Skip." };
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "Show one step of the welcome tour (the tour card's Next and Back) and remember it.",
    schema: z.object({ index: z.number().int().min(0).max(32) })
  })
  async welcomeTourStep({ index }) {
    const from = (await this._tourState())?.step;
    const payload = await this._showTourStep(index, Number.isInteger(from) && index < from ? -1 : 1);
    return { ok: true, step: payload.tour };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "Whether this user has seen the welcome tour, finished it, and the step an unfinished tour stopped at (canResume).",
    schema: z.object({}).optional()
  })
  async getWelcomeTourState() {
    const ctx = await this._tourContext().catch(() => ({}));
    return { ok: true, ...tourStatus(await this._tourState(), ctx) };
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The welcome tour was finished or skipped: remember it for this user and clear its highlights.",
    schema: z.object({ completed: z.boolean().optional(), step: z.number().int().min(0).max(32).optional() }).optional()
  })
  async endWelcomeTour({ completed = false, step = null } = {}) {
    await this._saveTourState({ seenVersion: TOUR_VERSION, completed: Boolean(completed), inProgress: false,
      ...(Number.isInteger(step) ? { lastStep: step, step, stepVersion: TOUR_VERSION } : {}), endedAt: new Date().toISOString() });
    this.appServer.io?.emit("assistant:show-how-end", { tour: true });
    return { ok: true, seen: true };
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The welcome tour's last step: one of its fixed \"Try asking the Assistant\" chips was pressed. Ends the tour as finished and opens the Assistant on a new conversation asking that question in the person's language.",
    schema: z.object({ chip: z.enum(Object.keys(TOUR_CHIPS)) })
  })
  async welcomeTourAsk({ chip }) {
    const t = await serverText(this.appServer);
    const text = t(TOUR_CHIPS[chip]);
    await this.endWelcomeTour({ completed: true, step: TOUR_STEPS.length - 1 });
    const agent = await this.appServer.getService("AIAgentService");
    const threadId = `t${Date.now()}_tour`;
    agent.converse(threadId, text, {}).catch((error) => this.log.warn("Welcome tour: question not sent", { error: error?.message }));
    const registry = await this.appServer.getService("DesktopAppRegistryService").catch(() => null);
    await registry?.launchApp?.("org.appmage.Agent", { threadId }).catch((error) => this.log.warn("Welcome tour: Assistant not opened", { error: error?.message }));
    return { ok: true, threadId, asked: text };
  }

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["which windows are open", "is the app open"], 
    description: "List tracked desktop windows.",
    // Open With cancellation is verified externally after its own view closes.
    ownerApps: ["org.appmage.TaskManager", "org.appmage.OpenWith", "org.appmage.Settings"],
    schema: z.object({}).optional()
  })
  async listWindows() {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.listWindows();
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Put an app window in mini mode (small, always on top, on every workspace, glided to one of nine places from Settings, or where the user last dragged it, when the compositor supports placement) or back to normal. The app resizes its own window (AppMageWindow.control(\"set-size\")); width/height are the mini size, used for placement.",
    schema: z.object({
      windowInstanceId: z.string().min(1).max(200),
      mode: z.enum(["mini", "normal"]),
      appId: z.string().max(256).optional(),
      anchor: z.enum(["top-left", "top-center", "top-right", "middle-left", "center", "middle-right", "bottom-left", "bottom-center", "bottom-right"]).optional(),
      width: z.number().int().min(120).max(8192).optional(),
      height: z.number().int().min(80).max(8192).optional()
    })
  })
  async setWindowMode(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.setWindowMode(payload);
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "A window's mode (mini or normal) and, while mini, its normal size: lets a page that reloaded inside a mini window pick its mode back up.",
    schema: z.object({ windowInstanceId: z.string().min(1).max(200) })
  })
  async getWindowMode({ windowInstanceId }) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.windowModes().current(windowInstanceId);
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, check: "DesktopWindowRpc.listCompositorViews", intents: ["work alongside me", "keep the assistant beside my work", "make room for the assistant", "put back the windows you moved"], 
    risk: "local-write",
    description: "Arrange an app with the Assistant's own window while it works (for any other arranging use tileWindows or placeWindow): side-by-side (the app 70 %, the Assistant as a full-height side panel), app-focus (the app fills the work area, the Assistant's window is minimized), split (two apps), or restore (put back what was moved). Apps are named by app id; a window the user has moved since is left alone.",
    schema: z.object({
      layout: z.enum(["side-by-side", "app-focus", "split", "restore"]),
      app: z.string().max(256).optional(),
      secondApp: z.string().max(256).optional()
    })
  })
  async arrangeWindows(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.arrangeWindows({ ...payload, threadId: "user" });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Request a compositor window action.",
    ownerApps: ["org.appmage.TaskManager"],
    schema: z.object({
      id: z.string(),
      expectedIncarnation: z.string().min(1).max(128).optional(),
      action: z.enum(["activate", "focus", "restore", "minimize", "unminimize", "maximize", "unmaximize", "toggle-maximize", "fullscreen", "unfullscreen", "close"])
    })
  })
  async performAction(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.performWindowAction(payload);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true,
    description: "Minimize, restore, maximize, close, focus or fullscreen an app's window, named by the app (\"files\", \"Text Editor\" or org.appmage.Files) or by words in its title (a file it shows, \"report.md\"); confirms the window's new state. Words: put away, hide, tuck away = minimize; full size, bigger, as big as possible = maximize; close only for close, quit, shut or exit the app (an app's window, never the things inside it, like a VM).",
    schema: z.object({
      app: z.string().min(1).max(256),
      action: z.enum(["minimize", "restore", "maximize", "unmaximize", "close", "focus", "fullscreen", "unfullscreen"]).describe("put away / hide / tuck away = minimize; close only when the user says close, quit, shut or exit; to close all windows, call it once for each app that listWindows names; to snap it to a side or a corner use DesktopWindowRpc.placeWindow")
    }),
    intents: ["minimize the window", "put it away", "hide the window", "maximize it", "make it full size", "fill the screen", "make it bigger to fill the screen", "make it full screen", "close the app", "close the window", "close all windows", "quit the app", "shut the app", "exit the app", "switch to the app", "switch to the window", "go to that window", "bring up the window", "focus the window", "bring the window back", "normal size", "bring up the window where my file is open", "the window with my document"],
    example: { app: "files", action: "minimize" },
    verifies: true
  })
  async windowAction(payload) {
    // The Assistant never closes an app that has unsaved work; the person decides. A window that
    // can ask (review, openWindow) is asked to close and shows its own Save / Don't Save / Cancel question.
    if (payload?.action === "close" && this.appServer.jobGrants?.current?.()) {
      const unsaved = await this._unsavedWork(payload.app);
      if (unsaved.length && unsaved.every((a) => a.review || a.openWindow)) {
        const result = await (await this.appServer.getService("DesktopWindowService")).windowAction(payload);
        if (result?.ok) return result;
        return { ok: false, code: "UNSAVED_WORK", asked: true, unsaved, error: `${payload.app} has unsaved work (${unsaved.map((a) => a.label).join(", ")}). The person is being asked on screen whether to save it; the window closes when they answer. Don't answer for them and don't try again.` };
      }
      if (unsaved.length) return { ok: false, code: "UNSAVED_WORK", unsaved, error: `${payload.app} has unsaved work (${unsaved.map((a) => a.label).join(", ")}). Don't close it; tell the person and let them save or close it.` };
    }
    const service = await this.appServer.getService("DesktopWindowService");
    return service.windowAction(payload);
  }

  async _unsavedWork(app) {
    const sessionEnd = await this.appServer.getService("SessionEndService").catch(() => null);
    const unsaved = (sessionEnd?.list?.() || []).filter((a) => a.kind === "unsaved");
    if (!unsaved.length) return [];
    const wanted = String(app || "").toLowerCase();
    let names = new Map();
    try { names = new Map(((await (await this.appServer.getService("DesktopAppRegistryService")).getApps()) || []).map((a) => [a.id, String(a.name || "").toLowerCase()])); } catch { /* ids only */ }
    return unsaved.filter((a) => {
      const id = a.app.toLowerCase();
      return id === wanted || id.endsWith(`.${wanted.replace(/\s+/gu, "")}`) || names.get(a.app) === wanted;
    });
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write", everyday: true, check: "DesktopWindowRpc.listCompositorViews",
    description: "Place an app's window, named by the app (\"files\", org.appmage.Files; without app, the window in front): snap it to a part of the screen (slot: left, right, top, bottom, top-left, top-right, bottom-left, bottom-right, left-third, center-third, right-third, left-two-thirds, right-two-thirds, center or full), give it any size anywhere (rect: x, y, width, height in pixels, or shares of the screen 0-1 with relative: true; or a size with align, e.g. {width: 1100, height: 820, align: center}), keep it on top of other windows or stop (onTop), move it to another workspace (workspace, numbered from 1) without switching there, or to another monitor (monitor: main, left, right, up, down, next, or its name; together with slot, that part of that monitor). Give one or more; an app with no window yet is started there. Confirms each from the compositor.",
    schema: z.preprocess(normalizePlacement, z.object({
      app: z.string().min(1).max(256).optional(),
      ...EXACT_WINDOW,
      slot: z.enum([...SLOTS]).optional(),
      side: z.enum(["left", "right"]).optional(),
      rect: z.object({ x: z.number().optional(), y: z.number().optional(), width: z.number().positive(), height: z.number().positive(), relative: z.boolean().optional(),
        align: z.enum([...ANCHORS]).optional().describe("instead of x and y: a size placed at an anchor of the screen (center, middle-right, ...)"),
        margin: z.number().min(0).max(400).optional().describe("with align: pixels in from the edges it touches") })
        .refine((r) => r.align || (Number.isFinite(r.x) && Number.isFinite(r.y)), { message: "rect needs x and y, or align" }).optional(),
      onTop: z.boolean().optional(),
      workspace: z.number().int().min(1).max(64).optional(),
      monitor: z.string().min(1).max(256).optional().describe("main, left, right, up, down (the monitor on that side), next, or a monitor's name")
    })),
    intents: ["snap the window to the left", "put it on the right half", "put it on the right side of the screen", "move it to the left", "snap it right", "put it in the top right corner", "make it a quarter of the screen", "put it in the bottom half", "make it take the left third", "center the window", "take up the whole screen without maximizing", "make it 800 by 600", "resize the window", "make the window bigger", "make the window smaller", "change the window size", "move the window up", "keep it on top", "always on top", "move the window to workspace 2", "send it to the other desktop", "move the window to the other monitor", "put it on the second screen", "move it to the main monitor", "send it to the left screen"],
    example: { app: "files", slot: "left" },
    verifies: true
  })
  async placeWindow(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    // No app named ("snap it right"): the window in front, never the Assistant's own
    // (2026-12-06: {side: "right"} with no app was refused and the snap reported done anyway).
    if (!payload.app && !payload.windowId) {
      const front = frontWindow(await service.listWindows());
      if (!front) return { ok: false, code: "NO_WINDOW", error: "No window is open to place; name the app." };
      payload = { ...payload, app: front.appId };
    }
    return service.placeWindow(payload);
  }

  /** For apps, through the app SDK (openOnOtherMonitor); the Assistant has placeWindow. */
  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false, paths: { filePath: "read" },
    schema: z.object({ appId: z.string().min(1).max(256), filePath: z.string().max(4096).optional(), tab: z.string().max(256).optional(), fullscreen: z.boolean().optional() }).strict()
  })
  async openOnOtherMonitor(payload) {
    return (await this.appServer.getService("DesktopWindowService")).openOnOtherMonitor(payload);
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write", everyday: true, check: "DesktopWindowRpc.listCompositorViews", verifies: true,
    description: "Tile apps' windows together, named by app: 2 side by side, 3 in columns, 4 in quarters, a grid past that, in the order given (the first is on the left); an app with no window yet is started in its place, so it opens and places in one call. Confirms each from the compositor.",
    intents: ["side by side", "put them side by side", "put the apps side by side", "put two apps side by side", "put files and the browser side by side", "split the screen between two apps", "tile my windows", "show these apps next to each other", "arrange these three apps in columns", "put four apps in quarters",
      // Two apps, each on its side: the first named side gets the first app (2026-12-07 run 160108,
      // g.chain3.side-by-side.*: the Assistant's own ui arrange was chosen, and the apps never tiled).
      "files on the left and the browser on the right", "the browser on one side and the mail on the other", "open two apps next to each other"],
    example: { apps: ["files", "browser"] },
    schema: z.object({
      apps: z.array(z.string().min(1).max(256)).min(2).max(9).optional(),
      windowIds: z.array(z.string().min(1).max(256)).min(2).max(9).optional().describe("exactly these open windows (ids of listWindows) instead of apps")
    }).refine((a) => a.apps || a.windowIds, "Give apps or windowIds.")
  })
  async tileWindows(payload) {
    return (await this.appServer.getService("DesktopWindowService")).tileWindows(payload);
  }

  @rpcMethod({ returns: "own", permission: "system-only", risk: "local-write", everyday: true, verifies: true,
    description: "Remember where an app's windows go, so each new window of it opens there: a named slot (left, right, top, bottom, top-left, top-right, bottom-left, bottom-right, left-third, center-third, right-third, left-two-thirds, right-two-thirds, center or full: the one that says all the person said: left two thirds is left-two-thirds, not left), a rect only for an exact size (pixels, or shares of the screen with relative: true), or neither to keep where its window is now. Places an open window there too when slot or rect is given.",
    intents: ["always open files on the left", "remember where this window is", "open the calculator in the top right from now on", "keep the terminal at the bottom every time", "make the text editor always open in the top-left corner"],
    example: { app: "files", slot: "left" },
    schema: z.preprocess(normalizePlacement, z.object({
      app: z.string().min(1).max(256),
      ...EXACT_WINDOW,
      slot: z.enum([...SLOTS]).optional(),
      rect: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(), relative: z.boolean().optional() }).optional()
    }))
  })
  async rememberWindowPlace(payload) {
    return (await this.appServer.getService("DesktopWindowService")).rememberWindowPlace(payload);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "DesktopWindowRpc.listWindowPlaces",
    description: "Stop remembering where an app's windows go: the place chosen for it and where it was last. Its windows open where the desktop puts them. Only the window's place: what the app itself remembers (its mode, history, where you were in it) is AppStateRpc.clearAppState.",
    intents: ["forget where files opens", "stop opening it there", "stop remembering where the calculator goes", "forget the window position you saved for files",
      // 2026-12-07 run 170113, g.today.place.forget / g.undo2.place.
      "stop putting the terminal in the top right"],
    schema: z.object({ app: z.string().min(1).max(256) })
  })
  async forgetWindowPlace(payload) {
    return (await this.appServer.getService("DesktopWindowService")).forgetWindowPlace(payload);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "Where each app's windows open (the place remembered for it: a slot or rect) and the saved window layouts (by name, with their apps). Answers \"where do you open X\".",
    intents: ["what layouts have I saved", "where does files open", "where do you open the calculator", "where will the terminal open", "which apps have a remembered place"],
    schema: z.object({}).optional()
  })
  async listWindowPlaces() {
    return (await this.appServer.getService("DesktopWindowService")).listWindowPlaces();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], returns: "own", permission: "system-only", risk: "local-write", everyday: true, verifies: true,
    description: "Save the open windows and where they are as a named layout (all of them, or only apps). Saving under an existing name replaces it.",
    intents: ["save this layout", "remember this window arrangement as work", "save my windows as coding"],
    example: { name: "work" },
    schema: z.object({ name: z.string().min(1).max(80), apps: z.array(z.string().min(1).max(256)).max(20).optional() })
  })
  async saveWindowLayout(payload) {
    return (await this.appServer.getService("DesktopWindowService")).saveWindowLayout(payload);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], returns: "own", permission: "system-only", risk: "local-write", everyday: true, verifies: true,
    description: "Bring back a saved window layout by name: open windows move into place; apps that are not open are opened straight into their places. Confirms each window.",
    intents: ["restore my work layout", "set up my windows like before", "bring back the coding layout", "load my layout",
      // 2026-12-07 run 170113, g.today.layout.restore: ran ui arrange (the Assistant's own window).
      "put my windows back the work way", "arrange my windows the coding way"],
    example: { name: "work" },
    schema: z.object({ name: z.string().min(1).max(80) })
  })
  async restoreWindowLayout(payload) {
    return (await this.appServer.getService("DesktopWindowService")).restoreWindowLayout(payload);
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Where each app's window was last (its size and position as shares of the screen, and its workspace), the apps that were open (reopened after a restart when that option is on), and the window options: snapToEdges, snapToGrid, snapGrid, rememberSize, rememberPosition, rememberWorkspace, reopenAppsOnLogin.",
    intents: ["where was files last", "which apps will reopen after a restart", "what do you remember about my windows"],
    schema: z.object({}).optional()
  })
  async getWindowMemory() {
    return (await this.appServer.getService("DesktopWindowService")).describeWindowMemory();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "DesktopWindowRpc.getWindowMemory", verifies: true,
    description: "Forget where an app's window was last and any place chosen for it, so it opens where the desktop puts it; without app, every app's last position (chosen places and saved layouts stay). Only window positions: what the app itself remembers (its mode, history, where you were in it) is AppStateRpc.clearAppState.",
    intents: ["forget where the calculator was", "stop opening files where I left it", "forget all window positions"],
    schema: z.object({ app: z.string().min(1).max(256).optional() }).optional()
  })
  async forgetWindowMemory(payload = {}) {
    return (await this.appServer.getService("DesktopWindowService")).forgetWindowMemory(payload || {});
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "destructive", check: "DesktopWindowRpc.listWindowPlaces",
    description: "Delete a saved window layout by name.",
    intents: ["delete the work layout", "remove that saved layout"],
    schema: z.object({ name: z.string().min(1).max(80) })
  })
  async deleteWindowLayout(payload) {
    return (await this.appServer.getService("DesktopWindowService")).deleteWindowLayout(payload);
  }

  @rpcMethod({ destinations: { "*": "none" }, permission: "system-only", agent: false,
    description: "Register this RPC connection as the shared transient-surface host.",
    schema: z.object({
      role: z.enum(["system_overlay", "dialog_overlay"]),
      viewportInsets: z.object({
        top: z.number().nonnegative(), bottom: z.number().nonnegative(),
        left: z.number().nonnegative(), right: z.number().nonnegative()
      }).optional(),
      // The host's CSS pixel size: devicePixelRatio and measured CSS pixels per logical pixel.
      viewportScale: z.object({
        devicePixelRatio: z.number().positive().max(16),
        cssPerLogical: z.number().positive().max(16).optional()
      }).optional()
    })
  })
  async registerTransientSurfaceHost(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.registerTransientSurfaceHost(this.socket, payload);
  }

  @rpcMethod({ destinations: { "*": "fetch" }, permission: "system-only",
    description: "Open registered web content in the shared cached system overlay.",
    schema: z.object({
      requestId: z.string().min(1).optional(),
      requireIdle: z.boolean().optional(),
      notAfter: z.number().finite().positive().optional(),
      expectedController: z.object({ surface: z.enum(["shell:system_overlay", "shell:dialog_overlay"]), controllerInstanceId: z.string().min(1).max(128), generation: z.number().int().min(1) }).optional(),
      component: z.enum(["launcher", "quick", "calendar", "context_menu", "tasks", "cloudsync", "systemmonitor", "screenshot", "keyring_prompt", "workspaces", "app_shell_menu", "browser_panel", "resource_picker", "dialog", "agent", "window_preview", "capture_card", "shortcuts", "displays", "quick_look"]),
      // "stacked": opens above the surface showing now (Quick Look over the launcher or a
      // file picker) instead of replacing it; closing it brings that surface back.
      lane: z.enum(["passive", "ambient", "interactive", "modal", "stacked"]).default("interactive"),
      source: z.object({
        appId: z.string().optional(),
        windowInstanceId: z.string().optional().nullable(),
        tabId: z.string().optional().nullable(),
        // "output": logical pixels on the source's monitor. "screen": the host page's own.
        coordinateSpace: z.enum(["screen", "output", "window"]).default("screen"),
        // The shell window asking (ShellSurface.js): the overlay opens on its monitor (TransientPlace).
        surface: z.string().regex(/^[A-Za-z0-9_.:@-]{1,96}$/u).optional(),
        // The source page's CSS pixel size, for a "window" anchor (TransientAnchorSpace).
        devicePixelRatio: z.number().positive().max(16).optional()
      }).default({ coordinateSpace: "screen" }),
      anchor: z.object({ x: z.number(), y: z.number(), width: z.number().min(0).default(0), height: z.number().min(0).default(0) }).default({ x: 0, y: 0, width: 0, height: 0 }),
      placement: z.enum(["top-start", "top-end", "bottom-start", "bottom-end", "left", "right", "center"]).default("bottom-start"),
      deadlineMs: z.number().int().min(1000).max(300000).optional(),
      behavior: z.object({
        keyboard: z.enum(["none", "navigation", "exclusive", "on-demand"]).default("navigation"),
        dismissOnEscape: z.boolean().default(true),
        dismissOnOutsideClick: z.boolean().default(true),
        dismissOnFocusLoss: z.boolean().default(true),
        toggle: z.boolean().default(false)
      }).default({}),
      props: z.record(z.any()).default({}),
      // A menu a panel applet opened (click or keyboard): the panel's menu bar arms hover-switching on this alone.
      owner: z.object({ kind: z.literal("panel-applet"), panelId: z.string().min(1).max(64), appletId: z.string().min(1).max(64) }).optional()
    })
  })
  async openTransientSurface(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    // The opener's identity (from its connection, not the payload) gets the result, nobody else.
    return service.openTransientSurface(payload, { requester: this.socket?.data || null, socketId: this.socket?.id || null });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "The overlay host reports where an open surface's card is on screen, for the panel's menu bar.",
    schema: z.object({
      requestId: z.string(), generation: z.number().int(),
      rect: z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().min(0).max(32767), height: z.number().min(0).max(32767) }),
      screen: z.object({ width: z.number().min(0).max(32767), height: z.number().min(0).max(32767) })
    })
  })
  async reportTransientGeometry(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.noteTransientGeometry(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "The overlay host reports that an open surface is on the screen.",
    schema: z.object({ requestId: z.string(), generation: z.number().int() })
  })
  async reportTransientShown(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.noteTransientShown(payload);
  }

  @rpcMethod({ destinations: { patch: "fetch" }, permission: "system-only", agent: false, description: "Patch an active transient surface.", schema: z.object({ requestId: z.string(), generation: z.number().int(), patch: z.record(z.any()).default({}) }) })
  async updateTransientSurface(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.updateTransientSurface(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false, description: "Close an active transient surface.", schema: z.object({ requestId: z.string(), generation: z.number().int(), reason: z.string().optional() }) })
  async closeTransientSurface(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.closeTransientSurface(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false, description: "Dismiss the matching active surface in a transient lane.", schema: z.object({ lane: z.enum(["passive", "ambient", "interactive", "modal", "stacked"]).default("interactive"), reason: z.string().optional(), component: z.string().optional(), sourceWindowInstanceId: z.string().optional().nullable() }).optional() })
  async dismissTransientSurface(payload = {}) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.dismissTransientSurface(payload);
  }

  @rpcMethod({ destinations: { payload: "fetch" }, permission: "system-only", agent: false, description: "Complete a transient surface with an action.", schema: z.object({ requestId: z.string(), generation: z.number().int(), action: z.string(), payload: z.any().optional() }) })
  async triggerTransientAction(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.triggerTransientAction(payload);
  }

  @rpcMethod({ destinations: { payload: "fetch" }, permission: "system-only", agent: false, risk: "local-write", description: "Dispatch a non-terminal interaction from an active transient surface.", schema: z.object({ requestId: z.string(), generation: z.number().int(), action: z.string(), payload: z.any().optional() }) })
  async interactTransientSurface(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.interactTransientSurface(payload);
  }

  @rpcMethod({ destinations: { "*": "fetch" }, permission: "system-only", description: "Request construction of a desktop context menu.", schema: z.any() })
  async requestContextMenu(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.requestContextMenu(payload);
  }

  @rpcMethod({ destinations: { "*": "fetch" }, permission: "system-only",
    description: "Broadcast click event from context menu to originator view.",
    schema: z.any()
  })
  async triggerMenuAction(payload) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.triggerMenuAction(payload);
  }

  @rpcMethod({ risk: "read", destinations: { "*": "none" }, permission: "system-only",
    description: "Get the currently active context menu configuration.",
    schema: z.any().optional()
  })
  async getActiveMenuConfig() {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.activeMenuConfig || null;
  }

  @rpcMethod({ permission: "system-only",
    risk: "read", everyday: true,
    description: "The apps pinned on the dock (the taskbar), in order. Not the launcher's pins: those are LauncherRpc.getPinnedApps. With isolateWorkspaces on, the current workspace's dock (or workspace n).",
    intents: ["what's pinned on my dock", "which apps are on the dock", "apps pinned to the taskbar"],
    schema: z.object({ workspace: z.number().int().min(1).max(81).optional() }).passthrough().optional()
  })
  async getPinnedAppIds(params) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.getPinnedAppIds({ workspace: params?.workspace });
  }

  // The whole list at once is the dock's own drag-and-drop; the Assistant pins one app
  // with setAppPinned (it replaced the list and asked for approval, run 170113 g.pins.files.to-dock-instead).
  @rpcMethod({ permission: "system-only", agent: false,
    description: "Set and broadcast the list of pinned app IDs.",
    schema: z.array(z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u)).max(256).refine(ids => new Set(ids).size === ids.length, "Pinned application IDs must be unique")
  })
  async setPinnedAppIds(ids) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.setPinnedAppIds(ids);
  }

  @rpcMethod({ permission: "system-only", everyday: true, check: "DesktopWindowRpc.getPinnedAppIds", intents: ["pin to the dock", "unpin from the dock", "add to the dock", "take off the dock", "remove app from the dock", "take app off the dock", "add app to the dock", "keep app in the dock", "unpin app"],  description: "Pin or unpin one app on the dock (its icon only; other pins and the dock itself stay). The launcher's pins are separate: the result says when the app is still pinned there. With isolateWorkspaces on, the current workspace's dock (or workspace n).",
    schema: z.object({ appId: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u), pinned: z.boolean(), beforeAppId: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/u).optional(), workspace: z.number().int().min(1).max(81).optional() }).strict() })
  async setAppPinned(params) {
    // An app hidden from the launcher (a helper such as baresip) is never what someone means by
    // "add the phone app to the dock" (2026-12-06): refused, naming the visible apps it relates to.
    if (params?.pinned !== false) {
      const apps = await (await this.appServer.getService("DesktopAppRegistryService"))?.getApps?.().catch?.(() => null) ?? null;
      // An id no app has ("org.appmage.MediaPlayer" for org.appmage.Media) was pinned and reported
      // done (2026-12-07 run 221207, g.pins.replace-dock): refused, naming the apps it may mean.
      if (Array.isArray(apps) && apps.length && !apps.some((a) => a.id === params?.appId)) {
        const want = String(params?.appId || "").toLowerCase().split(".").pop().replace(/[^a-z0-9]/gu, "");
        const near = apps.filter((a) => a.visible !== false && want && [a.id.split(".").pop(), a.name, ...(a.aliases || [])].some((w) => {
          const x = String(w || "").toLowerCase().replace(/[^a-z0-9]/gu, "");
          return x.length >= 3 && (want.includes(x) || x.includes(want));
        })).slice(0, 3).map((a) => ({ appId: a.id, name: a.name }));
        return { ok: false, code: "NOT_FOUND", error: `No app has the id ${params?.appId}; nothing was pinned.`, ...(near.length ? { didYouMean: near } : {}) };
      }
      const hidden = Array.isArray(apps) ? apps.find((a) => a.id === params?.appId && a.visible === false) : null;
      if (hidden) {
        const words = new Set([...(hidden.aliases || []), String(hidden.name || "").toLowerCase()].map((w) => String(w).toLowerCase()));
        const related = apps.filter((a) => a.visible !== false && a.id !== hidden.id && (a.aliases || []).some((w) => words.has(String(w).toLowerCase())))
          .slice(0, 3).map((a) => ({ appId: a.id, name: a.name }));
        return { ok: false, code: "HIDDEN_APP", error: `${hidden.name || hidden.id} is a background helper, not an app in the launcher; nothing was pinned.`, ...(related.length ? { didYouMean: related } : {}) };
      }
    }
    const service = await this.appServer.getService("DesktopWindowService");
    const result = await service.setAppPinned(params);
    // The launcher keeps its own pins. A dock pin says where else the app is still
    // pinned, so "put it in the dock instead" is not reported done while the launcher pin stays.
    if (params?.pinned === true && result?.success) {
      const launcher = await (await this.appServer.getService("OSConfigurationService"))?.getSettingsStrict?.("launcher-apps").catch?.(() => null);
      if (Array.isArray(launcher?.pinnedAppIds) && launcher.pinnedAppIds.includes(params.appId)) {
        return { ...result, alsoPinnedIn: ["launcher"], remaining: "still pinned in the launcher (start menu); unpin it there with LauncherRpc.setAppPinnedInLauncher" };
      }
    }
    return result;
  }

  @rpcMethod({ permission: "system-only",
    description: "Register or update a desktop window record.",
    schema: z.object({
      id: z.string().optional(),
      appId: z.string().optional(),
      title: z.string().optional(),
      state: z.string().optional()
    }).passthrough()
  })
  async registerWindow(windowState) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.registerWindow(windowState);
  }

  @rpcMethod({ permission: "system-only",
    description: "Do what a desktop keyboard shortcut does. action \"shortcuts\" shows or hides the sheet of every keyboard shortcut (Super+/); \"screenshot\" opens the screenshot toolbar, where the person picks an area, a window or the whole screen themselves (Print); \"displays\" the display choices of Super+P; launcher, quick_settings, notifications, tasks and workspace_overview are those panels. open: true shows a panel, false closes it; without open it toggles.",
    example: { action: "shortcuts", open: false },
    schema: z.object({
      action: z.string(),
      open: z.boolean().optional()
    }),
    intents: ["show me all the keyboard shortcuts", "open the shortcut sheet", "put the shortcuts cheat sheet on screen", "show me the list of shortcuts", "open the workspace overview",
      // 2026-12-07 run 160108, g.cap2.region: the reply told the person which key to press.
      "open the screenshot toolbar", "let me select an area to capture", "I want to choose what part of the screen to screenshot",
      // 2026-12-07 run 170113, g.today.sheet.hide / g.sheet2.fu.close: closing toggled it open again.
      "close the keyboard shortcuts", "hide the shortcut sheet"]
  })
  async triggerShortcut({ action, open }) {
    const service = await this.appServer.getService("DesktopShortcutService");
    return service.execute(action, { open });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only", description: "Get authoritative compositor workspace state.", schema: z.object({}).optional() })
  async getWorkspaceState() {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    // Always a fresh read: a cached state outlived closed windows when an event was missed.
    try {
      return await compositor.refresh();
    } catch (error) {
      const cached = compositor.getState();
      if (cached) return cached;
      throw error;
    }
  }

  @rpcMethod({ permission: "system-only",
    description: "Switch to compositor workspace coordinates. instant: without the slide animation (what the workspace overview does on every move). Answers the target and the compositor state after the switch.",
    schema: z.object({ x: z.number().int().min(0).max(8), y: z.number().int().min(0).max(8), output: z.string().optional(), instant: z.boolean().optional() })
  })
  async setWorkspace({ x, y, output, instant }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const result = await compositor.setWorkspace(x, y, output, { instant: Boolean(instant) });
    return { ...result, state: compositor.getState() };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "DesktopWindowRpc.getWorkspaceState",
    description: "Bring up a window by its compositor view id (the id getWorkspaceState lists under each workspace's windows): un-minimize, raise and focus it, switching to its workspace. What clicking a window in the workspace overview does.",
    intents: ["go to that window in the overview", "show me the window on the other desktop"],
    schema: z.object({ viewId: z.number().int().min(1) })
  })
  async focusCompositorView({ viewId }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const result = await compositor.call("appmage/focus-view", { id: viewId });
    if (result?.error) return { success: false, code: "TARGET_NOT_FOUND", error: result.error };
    const state = await compositor.refresh();
    return { success: Boolean(result?.focused), viewId, workspace: (state?.targets || []).find(t => t.current)?.id || null };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "DesktopWindowRpc.getWorkspaceState",
    description: "Move a window (compositor view id, as getWorkspaceState lists it) to the workspace at grid x, y without switching to it. What dragging a window onto another workspace in the overview does.",
    intents: ["move this window to the other desktop", "put the window on workspace 2"],
    schema: z.object({ viewId: z.number().int().min(1), x: z.number().int().min(0).max(8), y: z.number().int().min(0).max(8) })
  })
  async moveViewToWorkspace({ viewId, x, y }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const result = await compositor.call("vswitch/send-view", { x, y, "view-id": viewId });
    if (result?.error) return { success: false, code: "INVALID_COMMAND_INPUT", error: result.error };
    const state = await compositor.refresh();
    const moved = (state?.targets || []).some(t => t.workspaceX === x && t.workspaceY === y && t.windows?.some(w => Number(w.id) === viewId));
    return { success: moved, viewId, workspace: { x, y }, ...(moved ? {} : { code: "VERIFICATION_FAILED", error: "The window is not on that workspace" }) };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List compositor views (windows) with ids, geometry, workspace and state.",
    schema: z.object({}).optional()
  })
  async listCompositorViews() {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    return { views: await compositor.listViews() };
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Show a live, input-transparent compositor mirror of a window or workspace inside rect (output-local logical pixels), e.g. a dock hover preview or workspace-overview card. Ids are owned by the caller; reuse one to move it. With workspace and windowsOnly, only that workspace's windows over transparency (the card draws its own wallpaper and widgets). With workspace and desktop, only its wallpaper and desktop widgets: live for the current workspace, else as it was last left (refused before it was ever left). With measureOnly, only report the matched window's size (to lay a preview out before showing it).",
    schema: z.object({
      id: z.string().min(1).max(80).regex(/^[a-z0-9:_-]+$/iu),
      viewId: z.number().int().optional(),
      appId: z.string().max(256).optional(),
      title: z.string().max(1024).optional(),
      index: z.number().int().min(0).max(64).optional(),
      appIndex: z.number().int().min(0).max(64).optional(),
      workspace: z.object({ x: z.number().int().min(0).max(16), y: z.number().int().min(0).max(16) }).optional(),
      output: z.string().max(64).optional(),
      rect: MIRROR_RECT.optional(),
      fps: z.number().int().min(1).max(60).optional(),
      background: z.array(z.number().min(0).max(1)).length(4).optional(),
      padding: z.number().int().min(0).max(64).optional(),
      windowsOnly: z.boolean().optional(),
      desktop: z.boolean().optional(),
      measureOnly: z.boolean().optional()
    })
  })
  async setPreviewMirror({ id, viewId, appId, title, index, appIndex, workspace, output, rect, fps, background, padding, windowsOnly, desktop, measureOnly }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const ticket = compositor.mirrorTicket?.();
    if (!rect && !measureOnly) return { success: false, code: "INVALID_COMMAND_INPUT", error: "rect is required" };
    const look = { ...(background ? { background } : {}), ...(padding !== undefined ? { padding } : {}) };
    if (workspace) return mirrorOutcome({}, await compositor.setMirror({ id, workspace, output, rect, fps, windowsOnly, desktop, ticket, ...look }));
    const view = matchCompositorView(await compositor.listViews(), { viewId, appId, title, index, appIndex });
    if (!view) return { success: false, code: "TARGET_NOT_FOUND", error: "No such window" };
    const size = { width: Number(view.width) || 0, height: Number(view.height) || 0 };
    if (measureOnly) return { success: true, viewId: view.id, size };
    return mirrorOutcome({ viewId: view.id, size }, await compositor.setMirror({ id, view: view.id, output, rect, fps, ticket, ...look }));
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Remove this session's compositor mirrors whose id starts with prefix (all without one).",
    schema: z.object({ prefix: z.string().max(80).optional() }).optional()
  })
  async clearPreviewMirrors({ prefix = "" } = {}) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    return { success: true, ...(await compositor.clearMirrors(prefix)) };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List everything the capture backend can record: screens, windows, cameras (webcams, capture cards), microphones and desktop audio, each with the spec appmage-streamd records it by.",
    schema: z.object({}).optional()
  })
  async listCaptureSources() {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    return listCaptureSources({ compositor });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    check: "DesktopWindowRpc.getWorkspaceState",
    description: "Set how many workspaces there are (a grid of width x height; 3 x 1 is three side by side), and save it. To add or remove some, give add (+1 adds one column, -1 removes one) instead of width and height.",
    intents: ["add another workspace", "more workspaces", "remove a workspace", "how many workspaces"],
    schema: z.object({ width: z.number().int().min(1).max(9).optional(), height: z.number().int().min(1).max(9).optional(),
      add: z.number().int().min(-8).max(8).optional(), output: z.string().optional() })
  })
  async configureWorkspaceGrid({ width, height, add, output }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    // "add another workspace" without knowing how many there are now.
    if (add !== undefined) {
      if (!compositor.state) await compositor.refresh();
      const current = compositor.currentTarget(workspaceOutput(compositor.state) || null);
      if (!current) throw Object.assign(new Error("No active workspace to count from"), { code: "STATE_UNAVAILABLE" });
      width = Math.max(1, Math.min(9, current.gridWidth + add));
      height = current.gridHeight;
    }
    if (!width || !height) throw Object.assign(new Error("Give width and height, or add"), { code: "INVALID_COMMAND_INPUT" });
    const result = await compositor.configureWorkspaces(width, height, output);
    // Keep the saved grid in step (Settings saves it too), so the change survives a new
    // login whoever made it. A workspace without a name gets the next default one.
    const config = await this.appServer.getService("OSConfigurationService");
    const saved = await config.getSettings("workspaces") || {};
    if (saved.columns !== width || saved.rows !== height) {
      const names = Array.from({ length: width * height }, (_, i) => saved.names?.[i] || `Workspace ${i + 1}`);
      await config.saveSettings("workspaces", { ...saved, columns: width, rows: height, names });
    }
    return result;
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, check: "DesktopWindowRpc.getWorkspaceState", intents: ["go to workspace two", "switch workspace", "next desktop", "next workspace", "previous workspace", "the workspace on the left", "the workspace on the right"], 
    description: "Switch the active workspace: a number (index, from 1), or next/previous from the current one (direction). Returns the workspace it went to.",
    schema: z.object({
      index: z.number().int().min(1).max(9).optional(),
      direction: z.enum(["next", "previous"]).optional()
    }).refine((a) => a.index !== undefined || a.direction, "Give index (a number) or direction (next or previous).")
  })
  async switchWorkspace({ index, direction }) {
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      // next/previous depend on which workspace is current now: read it fresh, not from the cache
      // (2026-12-06: "previous workspace" on workspace 2 of 2 said "already on the last one").
      const state = await compositor.refresh();
      const targets = activeOutputTargets(state);
      // "go to the next workspace" switched to workspace 1 twice; next/previous are
      // worked out here, from the workspace that is current now.
      const picked = workspaceTarget(targets, { index, direction });
      if (!picked.ok) return { success: false, code: picked.code, error: picked.error };
      ({ index } = picked);
      const target = targets[index - 1];
      await compositor.setWorkspace(target.workspaceX, target.workspaceY, target.output);
      return { success: true, workspace: index, of: targets.length };
    } catch (err) {
      this.log.error(`switchWorkspace IPC failed: ${err.message}`);
      return { success: false };
    }
  }

  @rpcMethod({ permission: "system-only", evidence: "event",
    description: "Toggle Expo workspace view.",
    schema: z.object({})
  })
  async toggleExpo() {
    try {
      const windows = await this.appServer.getService("DesktopWindowService");
      return windows.openTransientSurface({
        component: "workspaces", lane: "interactive",
        source: { coordinateSpace: "screen" }, anchor: {}, placement: "center",
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true },
        props: {}
      });
    } catch (err) {
      this.log.error(`toggleExpo IPC failed: ${err.message}`);
      return { success: false };
    }
  }

  @rpcMethod({ destinations: { items: "fetch" }, permission: "system-only",
    description: "Update the registered system tray items.",
    schema: z.object({
      items: z.array(z.any())
    })
  })
  async updateTrayItems({ items }) {
    if (this.appServer?.io) {
      this.appServer.io.emit("tray-items-changed", { items });
    }
    return { success: true };
  }

  // System tray (StatusNotifierItem host). The D-Bus daemon owns the items; these reach it over the
  // Tray control socket. `service` is the item id the watcher publishes ("busname/path"); the
  // daemon resolves its bus name, object path and menu path itself, so only registered items can be
  // reached. Spec: desktop-shell-integration-architecture.md, "System tray (StatusNotifierItem)".
  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The tray items (StatusNotifierItems) currently registered, as the panel shows them.",
    schema: z.object({}).optional()
  })
  async getTrayItems() {
    const res = await trayControlRequest("/items", {});
    if (res.status !== 200) return { success: false, items: [], error: res.error || `status ${res.status}` };
    try { return JSON.parse(res.body); } catch (e) { return { success: false, items: [], error: e.message }; }
  }

  @rpcMethod({ paths: { menuPath: "none" }, permission: "system-only",
    risk: "local-write",
    description: "Send an interaction to a tray item: activate (primary click), secondary (middle click), context (right click on an item without a menu), scroll, or menu_click on one of its menu entries.",
    schema: z.object({
      service: z.string().min(1).max(512),
      action: z.enum(["activate", "secondary", "context", "scroll", "menu_click"]),
      x: z.number().optional(),
      y: z.number().optional(),
      id: z.number().optional(),
      delta: z.number().optional(),
      orientation: z.enum(["vertical", "horizontal"]).optional(),
      menuPath: z.string().optional()
    })
  })
  async interactWithTrayItem({ service, action, x = 0, y = 0, id = 0, delta = 0, orientation = "vertical" }) {
    this.log.info("Tray interaction", { service, action, id });
    const res = await trayControlRequest("/interact", { service, action, x: Math.round(x), y: Math.round(y), id, delta: Math.round(delta), orientation });
    let body = {};
    try { body = JSON.parse(res.body || "{}"); } catch {}
    return { success: res.status === 200, showMenu: body.showMenu === true, ...(res.status === 200 ? {} : { error: body.error || res.error || `status ${res.status}` }) };
  }

  @rpcMethod({ risk: "read", paths: { menuPath: "none" }, permission: "system-only",
    description: "Get a tray item's menu (com.canonical.dbusmenu layout, after AboutToShow).",
    schema: z.object({
      service: z.string().min(1).max(512),
      menuPath: z.string().optional()
    })
  })
  async getTrayMenu({ service }) {
    const res = await trayControlRequest("/menu", { service });
    if (res.error) return { success: false, error: res.error };
    try { return JSON.parse(res.body); } catch (e) { return { success: false, error: e.message }; }
  }


  // Windows whose page stopped responding (the native shell watches every WebView).
  async _frozenWindows() {
    const service = await this.appServer.getService("DesktopWindowService");
    return (service.frozenWindows ||= new FrozenWindows());
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "The shell's report that a window stopped (or started again) responding: unresponsive, diagnosed, prompted, waiting (the person chose Wait), stuck, reloaded or recovered. Sent by the desktop page.",
    schema: z.object({
      window: z.string().min(1).max(256),
      appId: z.string().max(256).optional(),
      kind: z.enum(["app", "shell"]).optional(),
      state: z.enum(["unresponsive", "diagnosed", "prompted", "waiting", "stuck", "reloaded", "recovered"]),
      diagnosis: z.object({}).passthrough().optional()
    }).passthrough()
  })
  async reportWindowResponsiveness(report) {
    const entry = (await this._frozenWindows()).report(report);
    if (!entry) return { ok: false };
    if (entry.state !== "diagnosed") this.log?.warn?.("Window responsiveness", { window: entry.window, appId: entry.appId, state: entry.state });
    this.appServer.io?.emit("desktop.window-responsiveness", entry);
    return { ok: true, state: entry.state };
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "Windows whose page has stopped responding (you can't click or type in them): app, how long, whether a Wait / Reload notice is showing, and what the shell found (stuck web process and why). recent: true also lists ones that came back in the last minutes.",
    intents: ["is an app frozen", "which window is not responding", "why can't I click in this window", "the assistant window is stuck", "an app froze"],
    schema: z.object({ recent: z.boolean().optional() }).optional()
  })
  async listFrozenWindows({ recent = false } = {}) {
    const windows = (await this._frozenWindows()).list({ recent });
    return { ok: true, windows, count: windows.filter((w) => w.state !== "recovered").length };
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Check now whether windows still respond (one app or window, or all of them): each is asked for a trivial answer; one that does not answer within the wait is reported frozen and shows Wait / Reload. Answers at once; read listFrozenWindows after waitSeconds.",
    intents: ["check if any window is frozen", "is the panel frozen", "check whether the assistant window responds"],
    schema: z.object({ app: z.string().min(1).max(256).optional() }).optional()
  })
  async checkFrozenWindows({ app } = {}) {
    let window;
    if (app) {
      const service = await this.appServer.getService("DesktopWindowService");
      const wanted = String(app).toLowerCase();
      const open = (await service.listWindows()) || [];
      window = (await this._frozenWindows()).find(app)?.window
        || open.find((w) => [w.windowInstanceId, w.appId, String(w.appId || "").split(".").pop()].some((v) => String(v || "").toLowerCase() === wanted))?.windowInstanceId
        || (["panel", "desktop", "system_overlay", "launcher"].includes(wanted) ? wanted : undefined);
      if (!window) return { ok: false, error: "NOT_FOUND", note: `No open window for ${app}.` };
    }
    this.appServer.io?.emit("desktop-window-probe", window ? { window } : {});
    let waitSeconds = 5;
    try {
      const behavior = await (await this.appServer.getService("OSConfigurationService"))?.getSettings?.("desktop-behavior");
      waitSeconds = Number(behavior?.frozenAppWaitSeconds) || 5;
    } catch {
      // The default wait applies.
    }
    return { ok: true, checking: window || "all", waitSeconds, note: `Read listFrozenWindows in ${waitSeconds + 1} seconds; a window that did not answer is listed there.` };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "DesktopWindowRpc.listFrozenWindows",
    description: "Recover a window that stopped responding: how: reload (default) ends its stuck page and loads it again (anything not saved in it may be lost); how: wait gives it more time and hides the notice. app is an app id or name, or a window id from listFrozenWindows.",
    intents: ["reload the frozen window", "the calculator is frozen, fix it", "restart the stuck app window", "unfreeze the assistant window", "wait for the app"],
    example: { app: "org.appmage.Files", how: "reload" },
    schema: z.object({ app: z.string().min(1).max(256), how: z.enum(["reload", "wait"]).optional() })
  })
  async recoverFrozenWindow({ app, how = "reload" }) {
    const frozen = await this._frozenWindows();
    let window = frozen.find(app)?.window;
    if (!window) {
      // Not reported as frozen (nobody clicked in it yet): use the app's open window.
      const service = await this.appServer.getService("DesktopWindowService");
      const wanted = String(app).toLowerCase();
      const open = (await service.listWindows()) || [];
      const match = open.find((w) => String(w.windowInstanceId || "").toLowerCase() === wanted)
        || open.find((w) => String(w.appId || "").toLowerCase() === wanted)
        || open.find((w) => String(w.appId || "").toLowerCase().split(".").pop() === wanted)
        || open.find((w) => String(w.title || "").toLowerCase() === wanted);
      window = match?.windowInstanceId;
    }
    if (!window) return { ok: false, changed: false, error: "NOT_FOUND", note: `No open window for ${app}.` };
    this.appServer.io?.emit("desktop-window-recover", { window, how });
    return { ok: true, changed: how === "reload", window, how,
      note: how === "reload" ? "Its page is being reloaded; check listFrozenWindows in a few seconds." : "It gets more time; the notice is hidden." };
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, evidence: "result",
    description: "Toggle desktop peek state (make windows transparent).",
    schema: z.object({
      active: z.boolean()
    })
  })
  async peekDesktop({ active }) {
    const service = await this.appServer.getService("DesktopWindowService");
    return service.peekDesktop({ active });
  }

  @rpcMethod({ permission: "system-only",
    description: "Broadcast Super/Meta key state to all client webviews.",
    schema: z.object({
      pressed: z.boolean()
    })
  })
  async setSuperKeyState({ pressed }) {
    if (this.appServer?.io) {
      this.appServer.io.emit("super-key-state-changed", { pressed });
    }
    return { success: true };
  }
}
