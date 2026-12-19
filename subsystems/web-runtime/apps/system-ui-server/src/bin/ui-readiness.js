// Shared by the CLI and tests. Document readiness is not app readiness.
export function exactUiTarget(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)
    || typeof document.controllerInstanceId !== "string" || !document.controllerInstanceId
    || !Number.isInteger(document.generation) || document.generation < 1) {
    throw Object.assign(new Error("INVALID_TARGET: resolved controllerInstanceId and generation are required."), { code: "INVALID_TARGET" });
  }
  if (document.componentInstanceId !== undefined && document.componentInstanceId !== null
    && (typeof document.componentInstanceId !== "string" || !document.componentInstanceId || document.componentInstanceId.length > 200)) {
    throw Object.assign(new Error("INVALID_TARGET: componentInstanceId must be a bounded live identity."), {code:"INVALID_TARGET"});
  }
  const keys = new Set(["surface", "appId", "windowInstanceId", "controllerInstanceId", "generation", "view", "controlId", "commandId", "componentInstanceId"]);
  return Object.fromEntries(Object.entries(document).filter(([key, value]) => keys.has(key) && value !== null && value !== undefined));
}

export function readyUiTarget(surfaces, surface) {
  const matches = surfaces.filter(item => item.surface === surface || item.instanceId === surface || item.controllerInstanceId === surface);
  if (matches.length > 1) throw Object.assign(new Error(`AMBIGUOUS_TARGET: multiple UI instances match ${surface}; use a controllerInstanceId`), { code: "AMBIGUOUS_TARGET" });
  return matches[0]?.readinessPhase === "ready" ? matches[0] : null;
}

// Lock the first observed incarnation, including while it is still loading.
export async function waitForUiReady(surface, { timeout, fetchSurfaces,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 120000) {
    throw Object.assign(new Error("Readiness timeout must be between 1 and 120000 milliseconds."), { code: "INVALID_TIMEOUT" });
  }
  const deadline = now() + timeout;
  let locked = null;
  let lastPhase = "not-registered";
  while (now() < deadline) {
    let surfaces;
    try { surfaces = await fetchSurfaces(Math.min(5000, Math.max(1, deadline - now()))); }
    catch (error) {
      const transient = ["ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENOENT"].includes(error?.code)
        || /^Timed out after \d+ms waiting for UiControllerRpc\.surfaces$/u.test(error?.message || "");
      if (!transient) throw error;
      lastPhase = "transport-unavailable";
      const remaining = deadline - now();
      if (remaining > 0) await sleep(Math.min(200, remaining));
      continue;
    }
    const matches = surfaces.filter(item => item.surface === surface || item.instanceId === surface || item.controllerInstanceId === surface);
    if (matches.length > 1) readyUiTarget(surfaces, surface); // explicit ambiguity
    const candidate = matches[0];
    if (candidate) {
      if (locked && (candidate.controllerInstanceId !== locked.controllerInstanceId || candidate.generation !== locked.generation)) {
        throw Object.assign(new Error("STALE_TARGET: UI incarnation changed while waiting for readiness."), { code: "STALE_TARGET" });
      }
      locked ||= { controllerInstanceId: candidate.controllerInstanceId, generation: candidate.generation };
      lastPhase = candidate.readinessPhase || "unknown";
      if (lastPhase === "ready") return candidate;
    } else lastPhase = locked ? "disconnected" : "not-registered";
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(200, remaining));
  }
  throw Object.assign(new Error(`TARGET_NOT_READY: ${surface}; last phase=${lastPhase}; timeout=${timeout}ms`),
    { code: "TARGET_NOT_READY", target: locked, readinessPhase: lastPhase });
}
