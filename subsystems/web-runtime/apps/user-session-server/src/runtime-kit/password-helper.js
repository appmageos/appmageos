// The one way to run the local password checker (appmage-authenticate.py): the password goes on
// stdin (`--stdin`), never in argv, which any local user can read through /proc.
// Output is drained, never kept or logged: it can name the account or echo input.
import { spawn } from "node:child_process";

export const PASSWORD_HELPER = "/usr/local/bin/appmage-authenticate.py";

/** Argv for checking USERNAME's password: never the password itself. */
export function passwordHelperArgs(username) {
  return [PASSWORD_HELPER, String(username), "--stdin"];
}

/** Run the helper; resolves {code} (0 = the password is right). */
export function runPasswordHelper(username, password, { spawnImpl = spawn, timeoutMs = 15_000, python = "python3" } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code }); } };
    const child = spawnImpl(python, passwordHelperArgs(username), { stdio: ["pipe", "ignore", "ignore"] });
    timer = setTimeout(() => { child.kill?.("SIGKILL"); finish(124); }, timeoutMs);
    child.on("error", () => finish(127));
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.on("error", () => {});
    child.stdin.end(`${password}\n`);
  });
}
