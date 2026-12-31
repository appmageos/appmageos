import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { registerAllServices } from "../../user-session-server/src/session/services.js";

const root = path.resolve(import.meta.dirname, "../../../../..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");

test("finite Root1 jobs are supervised by a non-enabled systemd template", () => {
  const unit = read("mkosi.extra/usr/lib/systemd/system/appmage-job@.service");
  assert.match(unit, /ExecStart=\/usr\/lib\/appmage\/appmage-job-worker %i/);
  assert.match(unit, /Restart=no/);
  assert.doesNotMatch(unit, /WantedBy=/);
});

test("system jobs join universal tasks while service state remains separate", async () => {
  const rpc = read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/TaskRunnerRpc.js");
  const adapter = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/RootJobService.js");
  assert.match(rpc, /RootJobService/);
  assert.match(adapter, /systemJob: true/);
  // Services are auto-discovered (see services.js), not explicitly
  // registerService()'d -- assert the actual registration outcome instead
  // of grepping registerService() source text.
  const registry = new ServiceRegistry();
  await registerAllServices(registry);
  assert.ok(registry.hasService("RootJobService"), "missing RootJobService registration");
  assert.doesNotMatch(adapter, /mount|drive/i);
});

test("durable job updates are event driven and routed by a typed channel", () => {
  const facade = read("mkosi.extra/usr/lib/appmage/appmage-dbus-server.py");
  const scheduler = read("mkosi.extra/usr/lib/appmage/appmage_storage_server/scheduler.py");
  const rootctl = read("mkosi.extra/usr/lib/appmage/appmage-rootctl");
  const adapter = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/RootJobService.js");
  const localTasks = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/TaskRunnerService.js");
  const applet = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/applets/TaskRunnerApplet.js");
  const overlay = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/TaskRunnerOverlay.js");
  assert.match(facade, /def JobChanged\(self, job_id\)/);
  assert.match(scheduler, /self\.service\.JobChanged\(job\["jobId"\]\)/);
  assert.match(rootctl, /connect_to_signal\("JobChanged",changed\)/);
  assert.match(adapter, /\["job-watch"\]/);
  assert.match(adapter, /startsWith\("storage\.sync\."\) \? "sync" : "tasks"/);
  assert.doesNotMatch(localTasks, /\/var\/lib\/appmage\/storage\/jobs/);
  assert.doesNotMatch(applet, /storage\.sync|storage-sync|storage\.account/);
  assert.doesNotMatch(overlay, /synchronize files|cloud sync|storage\.sync|storage\.account/);
});

test("sync failures notify once and applet state follows the newest typed result", () => {
  const adapter = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/RootJobService.js");
  const applet = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/applets/CloudSyncApplet.js");
  const overlay = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/CloudSyncOverlay.js");
  assert.match(adapter, /Cloud Sync needs attention/);
  assert.match(adapter, /notifiedFailureIds/);
  const settings = read("subsystems/web-runtime/apps/settings/src/client/components/OsSettingsShell.js");
  assert.match(overlay, /needsRepair \? "Fix Sync" : "Sync Now"/);
  assert.match(settings, /requestElevationForApp[\s\S]*storage\.manage/);
  assert.doesNotMatch(overlay, /runSyncPolicy[^;\n]*\.catch\(\(\) => \{\}\)/);
  assert.match(applet, /reconcileAuthoritativeState/);
  assert.match(applet, /if \(!isSyncing\) void this\.reconcileAuthoritativeState\(\)/);
});

test("terminal sync events cannot be resurrected by a stale ledger read", () => {
  const applet = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/applets/CloudSyncApplet.js");
  const overlay = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/CloudSyncOverlay.js");
  assert.match(applet, /terminalSyncTasks\.add\(task\.id\)/);
  assert.match(applet, /!this\.terminalSyncTasks\.has\(t\.id\)/);
  assert.match(applet, /if \(this\.terminalSyncTasks\.has\(task\.id\)\) return/);
  assert.doesNotMatch(applet, /terminalSyncTasks\.delete\(task\.id\)/);
  assert.match(overlay, /terminalSyncTasks\.add\(task\.id\)/);
  assert.match(overlay, /!this\.terminalSyncTasks\.has\(task\.id\)/);
  assert.match(overlay, /latestSync\?\.status === "failed"/);
  assert.doesNotMatch(overlay, /terminalSyncTasks\.delete\(task\.id\)/);
});

test("cloud sync applet binds after transport startup and keeps its badge inside the panel", () => {
  const applet = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/applets/CloudSyncApplet.js");
  assert.match(applet, /setInterval\(\(\) => this\.setupSocketListeners\(\), 100\)/);
  assert.match(applet, /this\._socketBound = true/);
  assert.match(applet, /void this\.reconcileAuthoritativeState\(\)/);
  assert.match(applet, /\.sync-badge[\s\S]*top: 0;[\s\S]*right: 0;/);
  assert.doesNotMatch(applet, /top: -3px|right: -3px/);
});

test("desktop task toasts share the notification region and terminal jobs cannot reappear", () => {
  const surface = read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  assert.match(surface, /os-toast-region/);
  assert.match(surface, /terminalTaskIds/);
  // Completed and cancelled cards dismiss themselves via the overlay's tracked timer (cancelled on dispose).
  assert.match(surface, /if \(task\.status !== "failed"\) this\._deferOverlay\(\(\) => card\.remove\(\), \d+\)/);
  assert.match(surface, /\.os-transient-status, \.os-notification-toast/);
  assert.match(surface, /task\.channel && task\.channel !== "tasks"/);
});

test("system job cancellation crosses the trusted session agent", () => {
  const adapter = read("subsystems/web-runtime/apps/system-ui-server/src/server/services/RootJobService.js");
  const agent = read("subsystems/web-runtime/session-agent/src/main.rs");
  assert.match(adapter, /Root1ClientService/);
  assert.match(adapter, /\["job-cancel", id\]/);
  assert.match(agent, /"job-cancel"[\s\S]*JobCancel/);
});
