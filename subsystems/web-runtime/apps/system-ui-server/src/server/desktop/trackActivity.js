// Runs `fn` as a session-end activity: registered while it runs, released after
// (outcome failed when it throws). Without SessionEndService (tests, early boot) it just runs fn.
// The registry is in memory, so this costs a few map operations per call.
export async function trackActivity(appServer, activity, fn) {
  let service = null;
  try { service = await appServer?.getService?.("SessionEndService"); } catch { service = null; }
  if (!service?.register) return fn();
  let registered = null;
  try { registered = service.register(activity); } catch { return fn(); }
  let outcome = "failed";
  try {
    const result = await fn();
    outcome = "done";
    return result;
  } finally {
    try { service.release(registered.id, { outcome }); } catch { /* already released */ }
  }
}
