// A question only the person at this computer can answer (allow an app, a device, a phone camera, a site; pick a file):
// one shell-drawn surface on the trusted system overlay, which no app can draw or answer.
//
// "Could not ask" is not an answer. When there is no overlay, or it does not report the question as being on the
// screen, this throws QUESTION_NOT_SHOWN and logs it, so a caller never records a refusal nobody gave.
import { randomUUID } from "node:crypto";
import { serverText } from "./serverText.js";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";

/** How long the person has to answer a yes or no question. */
export const QUESTION_MS = 60_000;

const log = Logger.getLogger("os-core", "person-question");

export function questionNotShown(reason) {
  return Object.assign(new Error(`The question could not be shown on this computer's screen (${reason})`), { code: "QUESTION_NOT_SHOWN", reason });
}

/**
 * @param {{ component?: string, props: object, deadlineMs: number, signal?: AbortSignal }} question  `signal` takes it back
 * @returns {Promise<{reason: string, action?: string, payload?: object}>} how it ended ("action", "escape", "timeout", ...)
 */
export async function showQuestion(appServer, { component = "dialog", props, deadlineMs, signal }) {
  const fail = (reason) => {
    log.warn("A question could not be shown", { component, reason });
    return questionNotShown(reason);
  };
  const windows = await appServer?.getService?.("DesktopWindowService");
  if (!windows?.openTransientSurface || !windows.awaitTransientResult) throw fail("no desktop");
  const requestId = randomUUID();
  const result = windows.awaitTransientResult(requestId);
  // A question behind another dialog waits its turn, and may never get it.
  let open = false, timer, takeBack;
  const unwatch = windows.observeTransients?.((change, record) => { if (change === "open" && record?.requestId === requestId) open = true; });
  try {
    const opened = await windows.openTransientSurface({
      requestId, component, lane: "modal", placement: "center", mustShow: true,
      source: { coordinateSpace: "screen" }, anchor: {}, deadlineMs,
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
      props,
    });
    takeBack = () => void windows.closeTransientSurface?.({ requestId, generation: opened?.generation, reason: "taken-back" });
    if (signal?.aborted) takeBack(); else signal?.addEventListener("abort", takeBack, { once: true });
    const ended = await Promise.race([result, new Promise((resolve) => { timer = setTimeout(() => resolve({ reason: "timeout" }), deadlineMs + 5000); })]);
    if (ended?.reason !== "action" && opened?.queued && !open) throw fail("behind another dialog");
    if (["not-shown", "host-unavailable"].includes(ended?.reason)) throw fail(ended.reason);
    return ended;
  } catch (error) {
    throw error?.code === "QUESTION_NOT_SHOWN" ? error : fail(error?.code || error?.message);
  } finally {
    clearTimeout(timer);
    if (takeBack) signal?.removeEventListener("abort", takeBack);
    unwatch?.();
    windows.forgetTransientResult?.(requestId);
  }
}

/**
 * An Allow / Don't allow question, humanOnly, so the Assistant and automation can't answer it either. Don't allow is
 * the default; Escape and no answer in time are "deny".
 * @param {(t: Function) => {title: string, message: string}} text  the question, in the person's language
 * @returns {Promise<"allow"|"deny">}
 */
export async function askPerson(appServer, text) {
  return (await askPersonWithSwitches(appServer, text)).answer;
}

/**
 * The same question with a switch for each thing it is about: `text` also gives `switches: [{id, label, on}]`. The
 * answer holds each of them as the person left it; one the answer doesn't report is off. `signal` takes the question back.
 * @returns {Promise<{answer: "allow"|"deny", switches: Record<string, boolean>}>}
 */
export async function askPersonWithSwitches(appServer, text, { signal } = {}) {
  const t = await serverText(appServer);
  const props = text(t);
  const ended = await showQuestion(appServer, {
    deadlineMs: QUESTION_MS, signal,
    props: {
      type: "choice", icon: "warning", humanOnly: true, ...props,
      actions: [
        { id: "deny", label: t("Don't allow"), primary: true },
        { id: "allow", label: t("Allow") },
      ],
    },
  });
  if (ended?.reason !== "action" || ended.action !== "allow") return { answer: "deny", switches: {} };
  return { answer: "allow", switches: Object.fromEntries((props.switches || []).map(({ id }) => [id, ended.payload?.switches?.[id] === true])) };
}
