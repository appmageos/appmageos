// First-run spec §5: while trying AppMageOS from its install drive, the administrator
// password prompt states the live account's password. It is the same on every drive, set by
// ensure-default-homed-user; installed systems and other accounts never see it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_ACCOUNT, liveAdminPasswordHint } from "../src/server/helpers/availability.js";
import OSElevationService from "../src/server/services/OSElevationService.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

test("the hint is the live account's password, only on the install drive and only for that account", async () => {
  assert.equal(await liveAdminPasswordHint("appmage", { media: "live" }), "appmage");
  assert.equal(await liveAdminPasswordHint("appmage", { media: "installed" }), null);
  assert.equal(await liveAdminPasswordHint("appmage", { media: "portable" }), null);
  assert.equal(await liveAdminPasswordHint("appmage", { media: "unknown" }), null);
  assert.equal(await liveAdminPasswordHint("meera", { media: "live" }), null);
});

test("it is the password the live session really sets", () => {
  const script = fs.readFileSync(path.join(REPO, "mkosi.extra/usr/lib/appmage/ensure-default-homed-user"), "utf8");
  assert.match(script, new RegExp(`echo "${LIVE_ACCOUNT.username}:\\$\\{APPMAGE_DEFAULT_PASSWORD:-${LIVE_ACCOUNT.password}\\}" \\| chpasswd`));
});

test("the elevation request for the live account carries it, and the prompt states it in words", async () => {
  const service = Object.create(OSElevationService.prototype);
  Object.assign(service, {
    identity: { requireCurrentUser: () => ({ userId: "999", username: "appmage", roles: ["admin"] }) },
    canAttemptElevation: () => true, hasPasswordlessSudo: async () => false,
    normalizeScopes: scopes => scopes,
  });
  service.availabilityContext = { media: "live" };
  const live = await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["disk.manage"] });
  assert.equal(live.requiresPassword, true);
  assert.equal(live.livePassword, "appmage");
  service.availabilityContext = { media: "installed" };
  assert.equal("livePassword" in await service.requestElevation({ appId: "org.appmage.Settings", scopes: ["disk.manage"] }), false);
  const base = fs.readFileSync(path.join(REPO, "subsystems/web-runtime/apps/system-ui-server/src/client/components/DesktopComponentBase.js"), "utf8");
  assert.match(base, /response\.livePassword\s*\? this\.t\("Enter the administrator password for \{user\}\. While you try AppMageOS, the password is \{password\}\."/);
});
