import { setTimeout as delay } from "node:timers/promises";
import { validateBrowserProfileId } from "../client/BrowserProfileStorage.js";

const busy = () => Object.assign(new Error("Browser profile is still in use. Try again later."), { code: "PROFILE_BUSY" });

/**
 * The caller holds exclusive admission for this profile through removal.
 * Its probe must check both open windows and native file handles. A closed
 * window alone is insufficient while WebKit's network process drains.
 * No force-close or default removal operation exists here.
 */
export async function withReleasedBrowserProfile(profileId, {
  isBusy, remove, timeoutMs = 120000, now = () => performance.now(), sleep = delay
}) {
  if (validateBrowserProfileId(profileId) === "default") throw new TypeError("Cannot remove Default");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000) throw new RangeError("Invalid release timeout");
  const deadline = now() + timeoutMs;
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(busy()), timeoutMs); });
  try {
    for (;;) {
      const occupied = await Promise.race([isBusy(profileId), expired]);
      const remaining = deadline - now();
      if (remaining <= 0) throw busy();
      if (occupied === false) break;
      if (occupied !== true) throw new Error("Browser profile occupancy unavailable");
      await Promise.race([sleep(Math.min(250, remaining)), expired]);
      if (now() >= deadline) throw busy();
    }
  } finally {
    clearTimeout(timer);
  }
  return remove(profileId);
}
