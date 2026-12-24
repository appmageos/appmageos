// Machine-level AppMage Account changes need an administrator of this computer (2026-12-07).
//
// Joining this computer to an AppMage Account (sign-in with "join", the joining key), releasing
// it, leaving the account on sign-out and changing who may remote-login to it decide who controls
// the machine, for every user on it. Like realmd's org.freedesktop.realmd.configure-realm
// (auth_admin_keep), only an administrator approves them; personal sign-in (relation 'personal':
// the person's own store, sync and AI) stays open to everyone.
//
// Two gates, the elevation chain every privileged Settings action uses
// (privilege-elevation-and-root-execution.md):
//   1. The RPC carries an elevation token with the `account.machine` scope, from the desktop's own
//      administrator prompt (OSElevationService: the person's password through PAM, only for a
//      member of the administrators group). A recent one is reused, like auth_admin_keep.
//   2. Root1 decides: MachineAccountAuthorize through the session agent, which needs that
//      administrator window, then polkit org.appmage.account.manage-machine plus the mirrored
//      window (Root1's authorization table). Enrolling and clearing the machine agent check the same action.
//
// The check here never records an elevation need, so the Assistant never asks for this password:
// its commands answer that an administrator must approve it in Settings (a human gate).

export const MACHINE_ACCOUNT_SCOPE = "account.machine";
export const MACHINE_ACCOUNT_ACTION = "org.appmage.account.manage-machine";
export const ADMIN_REQUIRED = "ADMIN_REQUIRED";
export const ADMIN_REQUIRED_MESSAGE = "Needs an administrator of this computer. Joining it to an AppMage Account, its joining key, releasing it and who may remote-login to it are approved by an administrator in Settings › Online Accounts, with their password. The Assistant can't approve this.";

const problem = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

async function service(appServer, name) {
  try { return await appServer?.getService?.(name); } catch { return null; }
}

/** The active `account.machine` grant carried by this call, or null. Records no elevation need. */
export async function machineAdminApproval(appServer, elevationToken) {
  if (!elevationToken) return null;
  const elevation = await service(appServer, "OSElevationService");
  return elevation?.checkElevationToken?.(elevationToken, { scopes: [MACHINE_ACCOUNT_SCOPE] }) || null;
}

/**
 * Whether the person signed in here is an administrator of this computer (for the Settings label):
 * the same rule the unlock itself applies (OSElevationService.canAttemptElevation: os:admin, root,
 * or the administrators group). Session roles alone missed the group, so an administrator in wheel
 * was told "An administrator must unlock Settings" with no Unlock button (ACCOUNT-leave, 2026-12-08).
 */
export async function isComputerAdministrator(appServer) {
  const identity = await service(appServer, "OSIdentityService");
  const elevation = await service(appServer, "OSElevationService");
  try {
    const user = identity?.getCurrentUser?.() || identity?.requireCurrentUser?.();
    if (!user) return false;
    if (typeof elevation?.canAttemptElevation === "function") return Boolean(elevation.canAttemptElevation(user));
    return Boolean(user.roles?.includes("os:admin") || user.uid === 0 || identity?.isUserInAdminGroup?.(user.username));
  } catch { return false; }
}

/** Root1's decision for an already approved change (session agent + polkit + window). */
export async function rootAuthorizesMachineChange(appServer) {
  const root = await service(appServer, "Root1ClientService");
  if (!root) throw problem(ADMIN_REQUIRED, ADMIN_REQUIRED_MESSAGE, { needsAdministrator: true, scope: MACHINE_ACCOUNT_SCOPE, action: MACHINE_ACCOUNT_ACTION });
  try {
    await root.run(["machine-account-authorize"], { timeout: 30_000, domain: "AppMage Account" });
  } catch (error) {
    throw problem(ADMIN_REQUIRED, `${ADMIN_REQUIRED_MESSAGE} (${error.message})`, { needsAdministrator: true, scope: MACHINE_ACCOUNT_SCOPE, action: MACHINE_ACCOUNT_ACTION });
  }
}

/**
 * Refuse unless an administrator approved this machine-level change: the token's grant, then
 * Root1. Returns the grant ({ expiresAt, ... }).
 */
export async function requireMachineAdmin(appServer, elevationToken) {
  const approval = await machineAdminApproval(appServer, elevationToken);
  if (!approval) {
    throw problem(ADMIN_REQUIRED, ADMIN_REQUIRED_MESSAGE, { needsAdministrator: true, scope: MACHINE_ACCOUNT_SCOPE, action: MACHINE_ACCOUNT_ACTION });
  }
  await rootAuthorizesMachineChange(appServer);
  return approval;
}
