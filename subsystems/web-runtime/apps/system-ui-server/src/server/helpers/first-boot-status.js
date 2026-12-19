// The login screen's view of a failed first-boot setup (first-run spec §1 "First login").
// appmage-firstboot records {state: "failed", code} in firstboot-status.json, and a provisioned
// machine whose plan was not applied leaves plan-failed.json (MachineProvisioning). Both hold a
// fixed code only. This returns that code, never file contents, paths or child output.
import { readFile } from "node:fs/promises";

export const FIRSTBOOT_STATUS_PATH = "/var/lib/appmage/provisioning/firstboot-status.json";
export const PLAN_FAILED_PATH = "/var/lib/appmage/provisioning/plan-failed.json";
const SAFE_CODE = /^[a-z0-9][a-z0-9-]{0,59}$/u;

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

const safeCode = code => (typeof code === "string" && SAFE_CODE.test(code) ? code : "unknown");

export async function readFirstBootStatus({ firstbootPath = FIRSTBOOT_STATUS_PATH, planFailedPath = PLAN_FAILED_PATH } = {}) {
  const firstboot = await readJson(firstbootPath);
  if (firstboot && typeof firstboot === "object" && firstboot.state === "failed") {
    return { state: "failed", source: "firstboot", code: safeCode(firstboot.code) };
  }
  const plan = await readJson(planFailedPath);
  if (plan && typeof plan === "object") return { state: "failed", source: "provisioning", code: safeCode(plan.code) };
  return { state: "ok" };
}
