/**
 * A request that needs an administrator's approval. When the approval ended a moment ago, the password is asked for once
 * more instead of calling the change a failure. Returns the answer, {} when none came, or null when nobody approved.
 */
export async function askApproved(shell, method, params, log) {
  for (let again = true; ; again = false) {
    let elevationToken;
    try { elevationToken = await shell.ensureElevated(); } catch { return null; }
    const answer = await shell.rpc(method, params, { elevationToken }).catch((error) => {
      log.warn("A request with an approval got no answer", { method, error: error?.message });
      return {};
    }) || {};
    if (answer.code !== "ADMIN_REQUIRED") return answer;
    shell.elevationToken = null;
    if (!again) return answer;
  }
}
