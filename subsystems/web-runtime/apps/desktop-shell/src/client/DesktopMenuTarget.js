import { contractError } from "@appmage/app-sdk/component";

// Legacy human requests have no exact builder precondition. Agent requests do.
export function assertMenuBuilderTarget(source, controller, now = Date.now()) {
  if (!source?.desktopTarget) return;
  const target = source.desktopTarget;
  if (target.surface !== "desktop" || target.controllerInstanceId !== controller?.instanceId || target.generation !== controller?.generation) throw contractError("STALE_TARGET", "Context-menu builder incarnation changed");
  if (!Number.isFinite(source.expiresAt) || source.expiresAt <= now) throw contractError("COMMAND_TIMEOUT", "Context-menu builder deadline elapsed");
  if (!source.overlayTarget?.controllerInstanceId || !Number.isInteger(source.overlayTarget?.generation) || source.overlayTarget.generation < 1 || source.overlayTarget.surface !== "shell:system_overlay") throw contractError("INVALID_TARGET", "Exact menu host required");
}
