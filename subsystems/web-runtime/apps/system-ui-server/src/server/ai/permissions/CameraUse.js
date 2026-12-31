// Whether a call puts the person's camera into a recording. Only the person decides that, each time: no profile, saved yes or
// reviewer answers for it. Leaving the camera out needs no question.
import { readCaptureSettings } from "../../helpers/capture-files.js";
import { commandNameOf, realOperations } from "./RealOperation.js";

// App commands go by their name alone: a target may name no app, or the desktop surface the Screenshot tool is shown on.
const CAPTURE = "command:screenshot.capture";
const keyOf = (id) => (commandNameOf(id) === null ? id : `command:${commandNameOf(id)}`);
const chooses = (input) => input?.camera === true || Boolean(input?.cameraName);
/** Asks for the camera. (The settings refuse it as well: only the person's own switch is remembered.) */
const CHOOSES = {
  [CAPTURE]: chooses,
  "command:screenshot.options.set": chooses,
  "rpc:CaptureRpc.setSettings": chooses,
  "rpc:CaptureRpc.setCamera": chooses,
  "rpc:OSConfigurationRpc.saveSettings": (params) => params?.name === "screenshot" && chooses(params.settings),
  "rpc:DesktopWindowRpc.openTransientSurface": (params) => Boolean(params?.component === "capture_card" && params.props?.camera),
};
/** Starts a recording as the person last set it up, so with the camera when that is on. */
const RECORDS = {
  [CAPTURE]: (input) => input?.camera !== false,
  "rpc:DesktopWindowRpc.triggerShortcut": (params) => params?.action === "screen_record",
  "rpc:DesktopWindowRpc.openTransientSurface": (params) => params?.component === "screenshot" && params.props?.quick === "screen_record",
  "rpc:OmniSearchRpc.executeAction": (params) => /(?:^|:)screen_record$/u.test(String(params?.payload?.shortcutAction || params?.itemId || "")),
};
/** A surface's name (desktop, shell:panel, app:calculator). A batch also takes the id of one live page there, and that names no place. */
const SURFACE_NAME = /^[a-z_]+(?::.+)?$/iu;
/** A press in the page Screenshot is in can be its Record button; one in a page nobody named can be too. */
const inItsPage = (args) => {
  const calls = [args, args?.params];
  const places = [...calls.map((call) => call?.target?.appId), ...calls.flatMap((call) => [call?.target?.surface, call?.surface]).filter((name) => SURFACE_NAME.test(String(name ?? "")))].filter(Boolean);
  return !places.length || places.some((place) => /screenshot|system_overlay/iu.test(String(place)));
};

export async function putsCameraInRecording(toolName, args, { appServer } = {}) {
  const operations = realOperations(toolName, args);
  // A method that passes another operation on is not in its own list, and its own inputs count too.
  if (toolName === "os_rpc_call") operations.push({ id: `rpc:${args?.method}`, params: args?.params });
  if (operations.some(({ id, params }) => CHOOSES[keyOf(id)]?.(params))) return true;
  if (!operations.some(({ id, params, control }) => RECORDS[keyOf(id)]?.(params) || (control && inItsPage(args)))) return false;
  try { return (await readCaptureSettings(appServer)).camera === true; } catch { return true; }   // can't be told: ask
}
