// The older live scripts give one answer for a whole job and don't say in which way they did it. While one runs,
// scripts/test/os-cfg-ran.sh writes down every call it makes; this reads from it in which ways each job was done.
import { WAYS } from "../test/live-app.mjs";

/** Lines of os-cfg-ran.sh: [{ kind: "command" | "control" | "rpc" | "screen", ok, window, what }]. */
export function readRan(text) {
  return text.split("\n").filter(Boolean).map((line) => {
    const [kind, status, target, what = ""] = line.split("\t");
    let window = null;
    try { window = JSON.parse(Buffer.from(target, "base64").toString()).controllerInstanceId || null; } catch { /* a call without a window */ }
    return { kind, ok: status === "0", window, what: kind === "screen" ? Buffer.from(what, "base64").toString() : what };
  });
}

const CLICKS = /\.click\(|dispatchEvent|"action"\s*:\s*"(?:click|type|key|press)"/u;
const names = (text, id) => new RegExp(`(?<![\\w.-])${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-]|\\.\\w)`, "u").test(text);

/**
 * The ways in which a script that passed did one job, from its calls:
 * - assistant: its command, control or method ran and answered well;
 * - person: a step that clicks or types names it on the screen;
 * - failure: it was refused once and ran well after that;
 * - reopen: it ran well in two windows, one opened after the other.
 * A way that the calls don't show is not proven, also when the script did it in a manner that can't be seen here.
 */
export function waysRan(reference, ran) {
  const own = ran.filter((call) => call.kind !== "screen" && call.what === reference), good = own.filter((call) => call.ok);
  const refused = own.findIndex((call) => !call.ok);
  const met = {
    person: ran.some((call) => call.kind === "screen" && call.ok && CLICKS.test(call.what) && names(call.what, reference)),
    assistant: good.length > 0,
    failure: refused >= 0 && own.slice(refused).some((call) => call.ok),
    reopen: new Set(good.map((call) => call.window).filter(Boolean)).size > 1,
  };
  return WAYS.filter((way) => met[way]);
}

/** The rows of an older script, told by way. A job that failed or wasn't run stays as it is. */
export function rowsByWay(rows, jobs, ran) {
  const reference = new Map(jobs.map((job) => [job.id, job.execution?.reference]));
  return rows.flatMap((row) => {
    if (row.way || row.status !== "passed" || !reference.get(row.job)) return [row];
    const ways = waysRan(reference.get(row.job), ran);
    return [row, ...ways.map((way) => ({ ...row, way }))];
  });
}
