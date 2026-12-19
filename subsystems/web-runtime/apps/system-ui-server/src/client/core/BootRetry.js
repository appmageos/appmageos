// A page whose startup fails only because the session runtime was
// away (user-session-server restarting) must try again by itself. Before
// this, index.html gave up after one attempt: the desktop, panel and overlay
// surfaces of a shell started during a restart stayed dead ("AuthRpc.
// getClientConfig timed out after 60000 ms") until the shell was restarted.
//
// The retry reloads the page: a half-started ApplicationClient has sockets,
// listeners and components that are not safe to start twice in place.

const STORAGE_KEY = "appmage.bootRetry";
const RETRYABLE_CODES = new Set(["RPC_TIMEOUT", "TRANSPORT_DISCONNECTED", "TRANSPORT_BACKPRESSURE"]);

export const BOOT_RETRY_BASE_MS = 1_000;
export const BOOT_RETRY_MAX_MS = 15_000;

/** True for a failure the next attempt can get past: the runtime was not reachable. */
export function isRetryableBootError(error) {
  if (!error) return false;
  if (error.retryable === true) return true;
  return RETRYABLE_CODES.has(error.code);
}

/** Delay before attempt `attempt` (1-based): 1 s, 2 s, 4 s, ... capped at 15 s. */
export function bootRetryDelay(attempt) {
  const n = Math.max(1, Number(attempt) || 1);
  return Math.min(BOOT_RETRY_MAX_MS, BOOT_RETRY_BASE_MS * 2 ** (n - 1));
}

function readAttempts(storage) {
  try {
    return Number(storage?.getItem(STORAGE_KEY)) || 0;
  } catch {
    return 0;
  }
}

/** Forget earlier failed attempts once a start succeeded. */
export function clearBootRetry(storage = globalThis.sessionStorage) {
  try { storage?.removeItem(STORAGE_KEY); } catch { /* storage unavailable */ }
}

/**
 * Schedule the next start after a retryable failure. Returns the scheduled
 * attempt ({attempt, delayMs}) or null when the error is not retryable, in
 * which case the caller shows its error as before.
 */
export function scheduleBootRetry(error, {
  storage = globalThis.sessionStorage,
  reload = () => globalThis.location?.reload(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
} = {}) {
  if (!isRetryableBootError(error)) return null;
  const attempt = readAttempts(storage) + 1;
  try { storage?.setItem(STORAGE_KEY, String(attempt)); } catch { /* storage unavailable */ }
  const delayMs = bootRetryDelay(attempt);
  setTimer(() => reload(), delayMs);
  return { attempt, delayMs };
}
