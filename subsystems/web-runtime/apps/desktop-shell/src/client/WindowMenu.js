// The window menu: the title bar's right click, Alt+Space and the window buttons in the panel all show this one.
// Every row acts on the window the menu was opened for, by its id and incarnation, never on "the active one" at the click.
// Spec: project/docs/architecture/design/ui/window-placement-tiling-and-layouts.md, "The window menu".
import { findOutput, knownOutputs } from "@appmage/app-sdk/presets";
import { tellPerson } from "./OpenFailure.js";

// Two groups, a line between them. The names are WindowSlots' slots.
export const MOVE_TO = [
  [["left", "Left half"], ["right", "Right half"], ["top", "Top half"], ["bottom", "Bottom half"]],
  [["top-left", "Top left"], ["top-right", "Top right"], ["bottom-left", "Bottom left"], ["bottom-right", "Bottom right"]],
  [["left-third", "Left third"], ["center-third", "Middle third"], ["right-third", "Right third"], ["left-two-thirds", "Left two thirds"], ["right-two-thirds", "Right two thirds"]],
  [["center", "Center"], ["full", "Fill the screen"]],
];
/** Four columns and the middle half: only on a monitor three times as wide as high, where they are of use. */
export const MOVE_TO_WIDE = [["left-quarter", "First quarter"], ["center-left-quarter", "Second quarter"], ["center-right-quarter", "Third quarter"], ["right-quarter", "Last quarter"], ["center-half", "Middle half"]];
const MAX_TILES = 9; // DesktopWindowRpc.tileWindows
/** How long the menu waits for the window list before it opens without it. */
export const WINDOW_MENU_WAIT_MS = 800;

const idOf = (win) => win.compositorId || win.id;

/** The window a menu was asked for: by id, else by the app window that asked, else the one in front. Null: none. */
export function menuWindow(windows, { winId, windowInstanceId, appId } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  if (winId) return list.find((win) => idOf(win) === winId) || null;
  if (windowInstanceId) return list.find((win) => win.windowInstanceId === windowInstanceId) || list.find((win) => win.active && win.appId === appId) || null;
  return list.find((win) => win.active) || null;
}

/** The windows "Tile the windows" lays out: those to be seen on WIN's workspace, WIN first. */
export function tileable(windows, win) {
  const here = win?.workspace;
  const same = (other) => !here || !other.workspace || (other.workspace.x === here.x && other.workspace.y === here.y && (other.workspace.output || "") === (here.output || ""));
  return [win, ...(windows || []).filter((other) => idOf(other) !== idOf(win) && !other.minimized && other.appId && same(other))].filter(Boolean);
}

/** The menu's rows. WIN null: only what needs no window read (it acts on the window in front). PLACES: listWindowPlaces' answer, or null.
 *  OUTPUTS: the monitors that are on. */
export function windowMenuItems({ title, win, winId, windows = [], places = null, outputs = knownOutputs() }) {
  const target = win ? { winId: idOf(win), nativeIncarnation: win.nativeIncarnation } : { winId };
  const row = (label, action, more = {}) => ({ type: "action", label, action, ...target, ...more });
  const items = [
    title ? { type: "header", label: title, literal: true } : { type: "header", label: "Window Options" },
    row("Minimize", "win_minimize"),
    row("Maximize", "win_maximize"),
  ];
  if (win?.appId) {
    const tiles = tileable(windows, win);
    const here = win.workspace?.output || "";
    const { width = 0, height = 0 } = findOutput(outputs, here) || {};
    const groups = height > 0 && width / height >= 3 ? [...MOVE_TO.slice(0, -1), MOVE_TO_WIDE, MOVE_TO.at(-1)] : MOVE_TO;
    const others = outputs.length > 1 ? outputs.filter((output) => output.name !== here) : [];
    items.push({ type: "divider" },
      { type: "submenu", label: "Move to", icon: "layout-split", children: groups.flatMap((group, index) => [
        ...(index ? [{ type: "divider" }] : []), ...group.map(([slot, label]) => row(label, "win_place", { slot })),
      ]) },
      ...(others.length ? [{ type: "submenu", label: "Move to Display", icon: "display", children: others.map((output) => row(output.description || output.name, "win_place", { monitor: output.name, literal: true })) }] : []),
      row("Tile the windows", "win_tile", { icon: "grid", windowIds: tiles.slice(0, MAX_TILES).map(idOf), disabled: tiles.length < 2 || tiles.length > MAX_TILES }));
    if (places?.ok) {
      const kept = (places.apps || []).some((entry) => entry.app === win.appId);
      items.push(row("Always open here", kept ? "win_place_forget" : "win_place_remember", { type: "checkbox", checked: kept, targetAppId: win.appId }),
        { type: "submenu", label: "Saved layouts", icon: "window-stack", children: [
          ...(places.layouts || []).map(({ name }) => row(name, "win_layout", { layout: name, literal: true })),
          ...(places.layouts?.length ? [{ type: "divider" }] : []),
          row("Save or delete a layout…", "win_layouts_settings"),
        ] });
    }
  }
  items.push({ type: "divider" }, row("Close Window", "win_close"));
  return items;
}

const REASONS = {
  NO_WINDOW: "That window is closed.", STALE_TARGET: "That window is closed.",
  NOT_CONFIRMED: "This app may keep a size of its own.", NO_SUCH_MONITOR: "That display is no longer connected.",
};

/** Run a row of the menu. OWNER: a desktop component (rpc, t, log). True when the row is one of these. */
export async function runWindowMenuAction(owner, data) {
  const window = { windowId: data.winId, expectedIncarnation: data.nativeIncarnation };
  const [failed, start] = {
    win_place: ["The window couldn't be moved", () => owner.rpc("DesktopWindowRpc.placeWindow", { ...window, ...(data.monitor ? { monitor: data.monitor } : { slot: data.slot }) })],
    win_tile: ["Some windows couldn't be moved", () => owner.rpc("DesktopWindowRpc.tileWindows", { windowIds: data.windowIds })],
    win_place_remember: ["The place couldn't be saved", () => owner.rpc("DesktopWindowRpc.rememberWindowPlace", { app: data.targetAppId, ...window })],
    win_place_forget: ["The place couldn't be saved", () => owner.rpc("DesktopWindowRpc.forgetWindowPlace", { app: data.targetAppId })],
    win_layout: ["Could not restore the layout.", () => owner.rpc("DesktopWindowRpc.restoreWindowLayout", { name: data.layout })],
    win_layouts_settings: ["Couldn't open Settings", () => owner.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "desktop-behavior" })],
  }[data.action] || [];
  if (!start) return false;
  const reply = await start().catch((error) => ({ ok: false, code: error?.code, error: error?.message }));
  if (reply?.ok === false || reply?.success === false) {
    owner.log?.warn?.("A window menu action failed", { action: data.action, code: reply.code || null, error: reply.error });
    const code = reply.code || reply.failed?.[0]?.code;
    await tellPerson(owner, { title: owner.t(failed), text: owner.t(REASONS[code] || "Try again in a moment."), category: "window-failed" });
  }
  return true;
}
