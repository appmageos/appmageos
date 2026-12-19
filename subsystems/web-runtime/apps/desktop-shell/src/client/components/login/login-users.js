// The accounts the sign-in screen offers. On a slow USB stick the services behind this can still be
// starting; an empty answer then made the screen offer an account that does not exist (2026-12-17).
// So "still starting" is asked again, up to a deadline, and a source that fails or is empty gives way
// to the next one.
const SOURCES = ["OSConfigurationRpc.getLoginUserRecords", "SystemRpc.listUsersWithDetails", "OSConfigurationRpc.getLoginUsers"];

export async function loadLoginUsers(rpc, { waitMs = 60_000, everyMs = 1_000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let starting = false;
    for (const method of SOURCES) {
      try {
        const users = await rpc(method);
        if (Array.isArray(users) && users.length) return users;
      } catch (error) {
        if (error?.code !== "SERVICE_STARTING") continue;
        starting = true;
        break;
      }
    }
    if (!starting || Date.now() + everyMs > deadline) return [];
    await new Promise(resolve => setTimeout(resolve, everyMs));
  }
}
