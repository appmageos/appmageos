// A print that failed: the shell knows (shell/src/print_notice.rs), the person sees it as a notification with what to do.
import { serverText } from "../desktop/serverText.js";

/** Said in the notice for each reason the shell tells; the printing library's own message is in the shell's log only. */
export const PRINT_FAILURES = Object.freeze({
  printer: "The printer wasn't found. Check that it's switched on and connected, then print again.",
  pages: "The document doesn't have these pages. Check the page numbers, then print again.",
  other: "Nothing was printed. Check that the printer is switched on and connected, then print again. For a PDF file, choose another folder.",
});

export async function notifyFailedPrint(appServer, reason) {
  const t = await serverText(appServer);
  // One id: another failure takes the place of the one before.
  await (await appServer.getService("OSNotificationService")).addNotification({
    id: "print-failed", appName: t("Printers"), icon: "printer", category: "printing",
    title: t("Your document wasn't printed"), text: t(PRINT_FAILURES[reason] || PRINT_FAILURES.other),
    actions: [{ id: "open-printers", label: t("Open printer settings"), rpc: "SystemRpc.openPrinterSettings", params: {} }],
  });
  return { ok: true };
}

export async function openPrinterSettings(appServer) {
  const result = await (await appServer.getService("DesktopAppRegistryService")).launchApp("org.appmage.Settings", { tab: "printers" });
  if (result?.success !== true) throw Object.assign(new Error("Settings did not open."), { code: "LAUNCH_NOT_CONFIRMED" });
  return { ok: true, windowInstanceId: result.windowInstanceId };
}
