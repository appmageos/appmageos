// The signed-in person's own login password, checked the way the lock screen checks it
// (AuthRpc.unlock): an unprivileged session asks the root framework service's
// AuthRpc.authenticate (PAM); a root process runs the PAM helper itself. Used by the lock
// screen and by "Show recovery code" (AccountSyncService.syncCode).
//
// Protected input: the password goes to the helper on stdin (`--stdin`), never in argv (argv is
// readable by every process through /proc). Diagnostics are fixed text: the helper's output and a
// delegated error can name the account or echo input, so neither is ever logged.
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { passwordHelperArgs } from "../../../../user-session-server/src/runtime-kit/password-helper.js";
import { spawn } from "node:child_process";

const defaultLog = Logger.getLogger("own-password");

/** Run the helper with the password on stdin; resolves {code}. Output is drained, never kept. */
function runHelper(file, args, { input, timeoutMs = 15_000 }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code }); } };
    const child = spawn(file, args, { stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(124); }, timeoutMs);
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function verifyOwnPassword(appServer, password, { root = Boolean(process.getuid && process.getuid() === 0), run = runHelper, fetchImpl = globalThis.fetch, log = defaultLog } = {}) {
  if (typeof password !== "string" || !password) return false;
  try {
    const identity = await appServer.getService("OSIdentityService");
    const username = identity.getCurrentUser().username;
    if (!root) {
      const response = await fetchImpl("http://localhost:7070/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "AuthRpc.authenticate", params: { username, password }, id: 1 }),
      });
      if (!response.ok) {
        log.error(`Password check delegation failed with status ${Number(response.status) || 0}`);
        return false;
      }
      const data = await response.json();
      if (data.error) {
        log.error("Password check delegation returned an error");
        return false;
      }
      return Boolean(data.result?.success);
    }
    const result = await run("python3", passwordHelperArgs(username), { input: `${password}\n` });
    if (result.code !== 0) log.warn(`Password check did not pass (exit ${Number(result.code) || 0})`);
    return result.code === 0;
  } catch {
    log.error("Password check could not run");
    return false;
  }
}
