import { contractError } from "@appmage/app-sdk/component";
export const transientTargetSchema = { type: "object", additionalProperties: false, required: ["requestId", "generation"], properties: {
  requestId: { type: "string", maxLength: 256 }, generation: { type: "integer", minimum: 1 }
} };
export function createTransientTargetGuard(owner, element, label) {
  const current = () => owner.config?.readTransientTarget?.() || null;
  const ready = () => Boolean(owner.active && element()?.isConnected && current());
  const assert = (target, signal) => {
    if (signal?.aborted) throw contractError("CANCELLED", `${label} operation cancelled`);
    if (!ready()) throw contractError("TARGET_NOT_READY", `${label} is not active`);
    const live = current();
    if (!target || live.requestId !== target.requestId || live.generation !== target.generation) throw contractError("STALE_TARGET", `${label} popup changed`);
  };
  return { current, ready, assert };
}
