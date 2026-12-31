// What a page does with an error nobody handled (app-spec.md, "A failure never covers a working window").
//
// It is logged. A window that is ready stays usable: one operation that failed is not a broken
// window. Only a window that never got ready may be covered, by the app's own `cover`.
//
// This is the only listener for them in the client; scripts/check-unhandled-failures.mjs enforces it.

/** WebKit reports a skipped resize notice as an error; nothing failed. */
const RESIZE_NOTICE = /^ResizeObserver loop/u;

/**
 * @param {object} options
 * @param {object} options.log       the owner's logger
 * @param {() => boolean} options.isReady  the window has shown its content once
 * @param {(message: string) => void} options.cover  shows that the window did not start
 * @returns {() => void} stops listening
 */
export function watchUnhandledFailures({ target = window, log, isReady, cover }) {
  const failed = (kind, error, message) => {
    if (RESIZE_NOTICE.test(message)) return;
    log.error("Unhandled failure", { kind, code: error?.code, error: message });
    if (!isReady()) cover(message);
  };
  const onError = (event) => failed("error", event.error, String(event.message || event.error?.message || "Unknown error"));
  const onRejection = (event) => failed("rejection", event.reason, String(event.reason?.message || event.reason || "Unknown error"));
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}
