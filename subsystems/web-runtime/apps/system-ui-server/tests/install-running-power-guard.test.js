// While AppMageOS is being installed, restart, power off, suspend and log out
// are refused with one sentence, from the installer's own progress (InstallerService), and the
// person sees it as a notification. Lock still works.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopSessionService, { INSTALL_RUNNING_SENTENCE } from "../src/server/services/DesktopSessionService.js";

function service({ progress, installed = false, installer = true }) {
  const performed = [];
  const notices = [];
  const services = {
    InstallerService: installer ? { isInstalled: async () => installed, getExecutionProgress: async () => progress } : null,
    OSNotificationService: { addNotification: async (notice) => { notices.push(notice); } },
    DesktopWindowService: { isSessionLocked: async () => false },
    SessionEndService: { begin: async () => ({ proceed: true }) },
    PowerService: { suspendGate: async () => ({ proceed: true }), suspendPolicy: async () => ({ allowed: true }) },
    OSConfigurationService: { getSettings: async () => ({ language: "en" }) },
  };
  const appServer = { getService: async (name) => { if (!services[name]) throw new Error(`no ${name}`); return services[name]; } };
  const session = Object.create(DesktopSessionService.prototype);
  Object.assign(session, { appServer, log: { info() {}, warn() {}, error() {} } });
  session.performAction = async (action) => { performed.push(action); return { accepted: true, action }; };
  return { session, performed, notices };
}

test("every power and session-end action is refused while an install runs", async () => {
  for (const action of ["reboot", "poweroff", "shutdown", "suspend", "logout", "hibernate"]) {
    const { session, performed, notices } = service({ progress: { running: true, complete: false, stepIndex: 2, stepTotal: 7 } });
    const result = await session.requestAction(action, { origin: "desktop" });
    assert.deepEqual(result, { accepted: false, action, code: "INSTALL_RUNNING", error: INSTALL_RUNNING_SENTENCE }, action);
    assert.deepEqual(performed, [], `${action} is never performed`);
    assert.equal(notices.length, 1); assert.equal(notices[0].text, "AppMageOS is being installed. Restart once it finishes.");
  }
});

test("lock still works during an install; everything works when no install runs or it finished", async () => {
  const running = service({ progress: { running: true, complete: false } });
  assert.equal((await running.session.requestAction("lock")).accepted, true);
  for (const progress of [{ running: false, complete: true, success: true }, { running: false, complete: false }, null]) {
    const { session, performed } = service({ progress });
    assert.equal((await session.requestAction("reboot")).accepted, true);
    assert.deepEqual(performed, ["reboot"]);
  }
  const installed = service({ progress: { running: true }, installed: true });
  assert.equal((await installed.session.requestAction("poweroff")).accepted, true, "an installed system never asks the installer");
  const none = service({ progress: null, installer: false });
  assert.equal((await none.session.requestAction("suspend")).accepted, true);
});
