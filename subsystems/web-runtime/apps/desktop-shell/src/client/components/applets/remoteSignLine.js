import { loginWords, summary } from "./remoteSignModel.js";

const RETRY_MS = 5000;

/** A line on a page without a panel. It cannot end a session: nobody has signed in there. `page` owns the page. */
function signLine(page, { method, event, words }) {
  const line = page.el("div", "os-remote-sign-line");
  line.setAttribute("role", "status");
  Object.assign(line.style, {
    position: "fixed", insetInline: "0", insetBlockEnd: "24px", textAlign: "center", pointerEvents: "none",
    color: "var(--os-on-color)", textShadow: "0 1px 4px color-mix(in srgb, var(--os-shadow-color) 70%, transparent)",
  });
  const show = (answer) => {
    const text = words(answer, (key, values) => page.t(key, values));
    line.textContent = text;
    line.hidden = !text;
  };
  let retry = null, told = false;
  // Not known is not "none": what was shown stays, and it is asked again until there is an answer.
  const ask = () => page.rpc(method).then(show).catch((error) => {
    if (!told) page.log.warn("Remote sessions unknown", { error: error?.message });
    told = true;
    clearTimeout(retry);
    if (!page._componentDisposed) retry = setTimeout(ask, RETRY_MS);
    retry?.unref?.();
  });
  show(null);
  page.socket?.on?.(event, (answer) => { clearTimeout(retry); show(answer); });
  page.socket?.on?.("connect", ask);
  ask();
  return line;
}

/** The lock screen: the person's own sessions, in the words of the panel. */
export const remoteSignLine = (page) => signLine(page, {
  method: "RemoteSignRpc.getSessions", event: "remote-sign-changed",
  words: (answer, t) => summary(Array.isArray(answer?.sessions) ? answer.sessions : [], t),
});

/** The login screen: only that a session shows it, and its kind. Nothing else is sent before anybody has signed in. */
export const loginSignLine = (page) => signLine(page, { method: "RemoteSignRpc.getLoginSign", event: "remote-login-sign-changed", words: loginWords });
