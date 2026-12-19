import { exec } from "child_process";
import { promisify } from "util";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";

const log = Logger.getLogger("os-core", "SystemdManager");
const execAsync = promisify(exec);

async function runSystemctl(action, appId) {
  const unitName = `app-${appId}.service`;
  const isMock = process.env.APPMAGE_SYSTEMD_MOCK === "true";
  
  if (isMock) {
    log.info(`Mock execution: systemctl --user ${action} ${unitName}`);
    return { stdout: `mock success: ${action} ${unitName}`, stderr: "" };
  }

  try {
    const { stdout, stderr } = await execAsync(`systemctl --user ${action} ${unitName}`);
    return { stdout, stderr };
  } catch (error) {
    log.error(`Error executing ${action} on ${unitName}:`, error);
    throw error;
  }
}

export async function startApp(appId) {
  return runSystemctl("start", appId);
}

export async function stopApp(appId) {
  return runSystemctl("stop", appId);
}

export async function freezeApp(appId) {
  return runSystemctl("freeze", appId);
}

export async function unfreezeApp(appId) {
  return runSystemctl("unfreeze", appId);
}
