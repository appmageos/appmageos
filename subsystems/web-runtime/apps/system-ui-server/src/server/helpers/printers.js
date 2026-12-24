/**
 * Changing the printers every account of this computer prints to. The rules: adding, removing and pausing one
 * needs an administrator, and so does someone else's print job. Printing, one's own jobs and one's own default
 * printer don't (they are CUPS' own per-person calls, SystemRpc). Root1 checks the approval again
 * (appmage_dbus_server/printers.py).
 */
export const PRINTER_SCOPE = "settings.system";

const adminRequired = () => Object.assign(new Error("Changing the printers of this computer needs an administrator: unlock Settings first."), { code: "ADMIN_REQUIRED" });

export async function changePrinters(appServer, context, request, log = null) {
  const elevation = await appServer.getService("OSElevationService");
  if (!elevation.verifyElevationToken(context?.elevationToken, { scopes: [PRINTER_SCOPE] })) throw adminRequired();
  try {
    await (await appServer.getService("Root1ClientService")).run(["printer-manage", JSON.stringify(request)], { timeout: 90_000, domain: "Printer" });
  } catch (error) {
    if (/administrator/iu.test(String(error?.message))) throw adminRequired(); // the approval ended meanwhile
    log?.warn("printers.change.failed", { action: request.action, error: error.message });
    throw Object.assign(new Error("The printer couldn't be changed."), { code: "PRINTER_CHANGE_FAILED" });
  }
  return { success: true };
}

export async function discoverPrinters(appServer) {
  return (await appServer.getService("Root1ClientService")).run(["printer-discover"], { timeout: 45_000, domain: "Printer" });
}
