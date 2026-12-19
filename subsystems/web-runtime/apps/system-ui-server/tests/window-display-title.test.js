import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

function normalize(title, app) {
  const service = Object.create(DesktopWindowService.prototype);
  service.findAppForCompositorWindow = () => app;
  return service.normalizeCompositorWindow({ id: "v1", app_id: "com.appmage.shell.desktop", title }, [app]);
}

const files = { id: "org.appmage.Files", name: "Files", icon: "folder" };

test("an app that never set a title shows its name, not its app id", () => {
  const win = normalize("org.appmage.Files | shared-org.appmage.Files - AppMageOS - org.appmage.Files", files);
  assert.equal(win.title, "Files");
  assert.equal(win.windowInstanceId, "shared-org.appmage.Files");
});

test("a real title is kept as the app set it", () => {
  assert.equal(normalize("Downloads | shared-org.appmage.Files - AppMageOS - org.appmage.Files", files).title, "Downloads");
  assert.equal(normalize("Report v2.final.docx | w1 - AppMageOS - org.appmage.Office", { id: "org.appmage.Office", name: "Office" }).title, "Report v2.final.docx");
});

test("a document title shaped like an id is not mistaken for one", () => {
  assert.equal(normalize("notes.final.md | w2 - AppMageOS - org.appmage.TextEditor", { id: "org.appmage.TextEditor", name: "Text Editor" }).title, "notes.final.md");
});

test("native provider identity beats a host title but a direct host id still wins", () => {
  const service = Object.create(DesktopWindowService.prototype);
  service.appHostWindowMap = new Map();
  const host = { id: "org.appmage.Calculator", name: "Calculator" };
  const guest = { id: "org.example.calc", name: "OpenCalc", nativeAppIds: ["waydroid.org.example.calc", host.id] };
  const win = { app_id: guest.nativeAppIds[0], title: "Calculator" };
  assert.equal(service.findAppForCompositorWindow(win, [host, guest]), guest);
  assert.equal(service.findAppForCompositorWindow({ ...win, app_id: host.id }, [guest, host]), host);
});

test("guest-only windows stay with their desktop while exact installed identities win", () => {
  const service = Object.create(DesktopWindowService.prototype);
  service.appHostWindowMap = new Map();
  const host = { id: "org.appmage.Calculator", name: "Calculator" };
  const desktop = { id: "org.appmage.BoxDesktop.test", name: "Android", launchMode: "box-desktop",
    nativeAppIds: ["Waydroid"], nativeAppPrefixes: ["waydroid."] };
  const win = { app_id: "waydroid.com.android.calculator2", title: "Calculator" };
  const guest = { id: "com.android.calculator2", nativeAppIds: [win.app_id] };
  assert.equal(service.findAppForCompositorWindow(win, [host, desktop]), desktop);
  assert.equal(service.findAppForCompositorWindow(win, [host, desktop, guest]), guest);
  assert.equal(service.findAppForCompositorWindow({ ...win, app_id: host.id }, [desktop, host]), host);
  assert.equal(service.normalizeCompositorWindow({ app_id: "Waydroid", title: "Waydroid" }, [desktop]).title, "Android");
});
