// A print that fails before the print queue has it is told to the person, in words, with a way to the printers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { notifyFailedPrint, openPrinterSettings, PRINT_FAILURES } from "../src/server/helpers/failed-print.js";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { WindowResponsivenessBridge } from "../../desktop-shell/src/client/components/desktop/WindowResponsivenessBridge.js";
import { BrowserProcessBridge } from "../../browser/src/client/BrowserProcessBridge.js";

const EVENT = "appmage-print-failed";

test("the notice says what to do and opens Settings at Printers", async () => {
  const launched = [];
  const services = { DesktopAppRegistryService: { launchApp: async (...args) => { launched.push(args); return { success: true, windowInstanceId: "w1" }; } } };
  const appServer = { getService: async (name) => services[name] };
  const notifications = services.OSNotificationService = new OSNotificationService(appServer, {});
  notifications.contextManager = { get: () => "public" };
  await notifyFailedPrint(appServer, "pages");
  await notifyFailedPrint(appServer, "printer");
  assert.equal(notifications.notifications.length, 1, "the last failure only");
  const [notice] = notifications.notifications;
  assert.equal(notice.title, "Your document wasn't printed");
  assert.equal(notice.text, PRINT_FAILURES.printer);
  assert.equal(notice.toast, true);
  await notifications.invokeAction(notice.id, "open-printers");
  assert.deepEqual(launched, [["org.appmage.Settings", { tab: "printers" }]]);
  services.DesktopAppRegistryService.launchApp = async () => ({ success: false });
  await assert.rejects(openPrinterSettings(appServer), { code: "LAUNCH_NOT_CONFIRMED" });
});

test("the desktop's page and the Browser's page both pass the failure on", async () => {
  for (const Bridge of [WindowResponsivenessBridge, BrowserProcessBridge]) {
    const calls = [], target = new EventTarget();
    const bridge = await new Bridge({ target, post: () => {}, rpc: async (method, params) => { calls.push([method, params]); return {}; } }).start();
    target.dispatchEvent(Object.assign(new Event(EVENT), { detail: { reason: "printer" } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(calls.at(-1), ["SystemRpc.reportFailedPrint", { reason: "printer" }], Bridge.name);
    bridge.stop();
    const before = calls.length;
    target.dispatchEvent(Object.assign(new Event(EVENT), { detail: { reason: "printer" } }));
    assert.equal(calls.length, before);
  }
});

test("every text is there in five languages", async () => {
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const key of ["Your document wasn't printed", "Open printer settings", ...Object.values(PRINT_FAILURES)]) {
      assert.ok(words[key], `${language}: ${key}`);
      if (language !== "en") assert.notEqual(words[key], key);
    }
  }
});
