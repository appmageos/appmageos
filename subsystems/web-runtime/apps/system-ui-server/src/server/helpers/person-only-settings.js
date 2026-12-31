// Settings only the person's own switch may change, whoever saves the group: the Assistant, an undo, an app, a whole
// group saved by a page that read it earlier. OSConfigurationService asks here at the one place every save goes through.
import { AsyncLocalStorage } from "node:async_hooks";
import { humanOnlyError } from "./agent-actor.js";
import { personAgreed } from "./persons-yes.js";
import { writer } from "./whose-words.js";

const RECORDING_CAMERA = { camera: false, cameraName: "", cameraCorner: "bottom-right" };
const choosing = new AsyncLocalStorage();

/** Runs the save of the person's own switch (CaptureRpc.setCamera). */
export const byThePersonsSwitch = (save) => choosing.run(true, save);

/** What decides whether the Assistant answers a phone line's calls, and which agent may use the line. */
const ANSWERS_CALLS = ["agentIncomingPolicy", "agentReceiveCalls", "defaultAgentId"];

/**
 * Which accounts the Assistant may use and which calls it answers is the person's decision. UserAccountService asks here
 * at the one place every change of an account goes through, so no wider change of the Assistant's, an automation's or an
 * app's carries it along. Its instructions for a call are open to it. A new account is made with the Assistant's access
 * as its service has it by default, so there only the calls are asked about.
 */
export function refuseOwnAccess({ agentAccess, config, credentials } = {}) {
  if (writer() === "person" || personAgreed("AccountRpc.setAssistantCalls")) return;
  if (agentAccess !== undefined || ANSWERS_CALLS.some((key) => config?.[key] !== undefined || credentials?.[key] !== undefined)) throw humanOnlyError("The Assistant's own access to an account");
}

/** The keys no undo may bring back, so the history doesn't keep them. */
export const notInHistory = (group) => (group === "screenshot" ? RECORDING_CAMERA : {});

/** Throws when this save would put the person's camera into their recordings, or another camera than they chose. Leaving it out is always fine. */
export function refusePersonOnly(group, before, after) {
  if (group !== "screenshot" || choosing.getStore()) return;
  const changed = (key) => (after?.[key] ?? RECORDING_CAMERA[key]) !== (before?.[key] ?? RECORDING_CAMERA[key]);
  const on = Boolean(after?.camera) && Object.keys(RECORDING_CAMERA).some(changed);
  if (on || (after?.cameraName && changed("cameraName"))) throw Object.assign(new Error("The camera in recordings is switched on in Screenshot, by the person"), { code: "CAMERA_NOT_ALLOWED" });
}
