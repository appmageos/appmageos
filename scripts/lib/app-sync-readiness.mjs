import {stat} from "node:fs/promises";

/** A previously failed user runtime must not disappear from the refresh gate. */
export function activeSessionRuntimeUnits(text) {
  const units = [], seen = new Set();
  for (const line of String(text).split("\n")) {
    const fields = line.trim().replace(/^●\s*/u, "").split(/\s+/u);
    if (!/^user-session-server@\d+\.service$/u.test(fields[0])) continue;
    if (fields[2] !== "active" || seen.has(fields[0])) {
      throw Object.assign(new Error(`Session runtime must be recovered before shared sync: ${fields[0]}`), {code:"SESSION_RUNTIME_NOT_READY"});
    }
    seen.add(fields[0]); units.push(fields[0]);
  }
  return units;
}

/** Type=simple returns before the transport socket has been bound. */
export async function verifySessionRuntime(uid, {run, now=Date.now,
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  hasTransport=async () => {
    try {return (await stat(`/run/appmage/sessions/${uid}/transport.sock`)).isSocket();}
    catch (error) {if (error.code === "ENOENT") return false;throw error;}
  }}) {
  if (!/^\d+$/u.test(String(uid))) throw new Error("INVALID_SESSION_UID");
  const deadline=now()+20000;
  while (!(await hasTransport())) {
    if (now()>=deadline) throw Object.assign(new Error("Session transport did not become ready"),{code:"TIMEOUT"});
    await sleep(Math.min(200,deadline-now()));
  }
  await run("os-cfg", ["rpc", "call", "UiControllerRpc.surfaces", JSON.stringify({detail:"compact"}), "--uid", String(uid), "--timeout", "20000"]);
}

/** A shared refresh is not successful merely because systemd accepted restart. */
export async function verifyNativeUi(uid, {run, restartShell}) {
  const wait = async () => {
    const result = await run("os-cfg", ["ui", "wait-ready", "desktop", "--uid", String(uid), "--timeout", "10000"]);
    const target = JSON.parse(result.stdout);
    if (target.readinessPhase !== "ready" || !target.controllerInstanceId || !Number.isInteger(target.generation)) {
      throw Object.assign(new Error("Invalid UI readiness result"), {code:"UI_REFRESH_NOT_READY"});
    }
    return target;
  };
  try { return await wait(); }
  catch (error) {
    // Exactly one native startup retry; no credential refresh, auth fallback,
    // compositor restart, indefinite retry or swallowing source/runtime errors.
    if (!/TARGET_NOT_READY|STALE_TARGET|TIMEOUT|Timed out after \d+ms waiting for UiControllerRpc\.surfaces/u.test(`${error.code || ""} ${error.stderr || ""} ${error.stdout || ""}`)) throw error;
    await restartShell();
    return await wait();
  }
}
