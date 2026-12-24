// Makes an account's session secret the way root does at login (scripts/ensure-session-secret.sh).
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const script = new URL("../../scripts/ensure-session-secret.sh", import.meta.url).pathname;
export const ensureSecret = (root, uid = process.getuid()) => promisify(execFile)("bash", [script, String(uid)],
  { env: { ...process.env, APPMAGE_SESSION_SECRETS: root, APPMAGE_GATEWAY_GROUP: String(process.getgid()) } });
