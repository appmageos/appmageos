import http from "node:http";
import os from "node:os";

/**
 * What the print system knows about its jobs beyond what lpstat prints: the document's name, how the job
 * really stands and why. One IPP Get-Jobs request (RFC 8011) over the print system's own local socket.
 * CUPS hides the names of other people's documents, so those jobs come back without one.
 */
const SOCKET = "/run/cups/cups.sock", LIMIT_BYTES = 4 * 1024 * 1024;
const GET_JOBS = 0x000a, INTEGER = 0x21, ENUM = 0x23, NAME = 0x42, KEYWORD = 0x44, URI = 0x45, CHARSET = 0x47, LANGUAGE = 0x48;
const JOB_GROUP = 0x02, END = 0x03;
const WANTED = ["job-id", "job-name", "job-state", "job-state-reasons", "job-printer-state-reasons", "time-at-processing"];
/** job-state (RFC 8011, 5.3.7) in this system's words. */
const STATES = Object.freeze({ 3: "waiting", 4: "held", 5: "printing", 6: "stopped", 7: "cancelled", 8: "failed", 9: "finished" });
/** The reasons a person can do something about; the first that fits is told. */
const REASONS = [
  [/^(?:media-empty|media-needed|media-low-empty)/u, "paper-empty"],
  [/^media-jam/u, "paper-jam"],
  [/^(?:toner-empty|marker-supply-empty|marker-ink-empty)/u, "ink-empty"],
  [/^(?:cover-open|door-open|interlock-open)/u, "cover-open"],
  [/^(?:offline|shutdown|timed-out|cups-remote-stopped)/u, "unreachable"],
  [/^cups-(?:missing|insecure)-filter/u, "driver-problem"],
  [/^cups-held-for-authentication/u, "sign-in-needed"],
  [/^document-(?:format|unprintable|access)/u, "document-problem"]
];

function attribute(tag, name, value) {
  const label = Buffer.from(name), body = tag === INTEGER ? Buffer.alloc(4) : Buffer.from(value);
  if (tag === INTEGER) body.writeInt32BE(value);
  const head = Buffer.alloc(3), length = Buffer.alloc(2);
  head[0] = tag; head.writeUInt16BE(label.length, 1); length.writeUInt16BE(body.length);
  return Buffer.concat([head, label, length, body]);
}

export function getJobsRequest(user) {
  return Buffer.concat([
    Buffer.from([2, 0, GET_JOBS >> 8, GET_JOBS & 0xff, 0, 0, 0, 1, 0x01]),
    attribute(CHARSET, "attributes-charset", "utf-8"), attribute(LANGUAGE, "attributes-natural-language", "en"),
    attribute(URI, "printer-uri", "ipp://localhost/"), attribute(NAME, "requesting-user-name", user),
    attribute(KEYWORD, "which-jobs", "all"),
    ...WANTED.map((name, index) => attribute(KEYWORD, index ? "" : "requested-attributes", name)),
    Buffer.from([END])
  ]);
}

/** The jobs in an IPP answer, one plain object of attribute lists each. Throws on a refusal or a cut answer. */
export function readJobsAnswer(answer) {
  const status = answer.readUInt16BE(2);
  // 0x0406: "not found", which is how some versions say that there is no printer and so no job.
  if (status === 0x0406) return [];
  if (status >= 0x0100) throw Object.assign(new Error("The print system refused the question"), { code: "PRINT_JOBS_REFUSED", status });
  const jobs = [];
  let at = 8, job = null, name = "";
  for (;;) {
    const tag = answer.readUInt8(at); at += 1;
    if (tag === END) return jobs;
    if (tag < 0x10) { job = tag === JOB_GROUP ? {} : null; if (job) jobs.push(job); continue; }
    const nameLength = answer.readUInt16BE(at); at += 2;
    if (nameLength) name = answer.toString("utf8", at, at + nameLength);
    at += nameLength;
    const length = answer.readUInt16BE(at); at += 2;
    if (at + length > answer.length) throw Object.assign(new Error("The print system's answer ends too early"), { code: "PRINT_JOBS_UNREADABLE" });
    if (job) (job[name] ||= []).push((tag === INTEGER || tag === ENUM) && length === 4 ? answer.readInt32BE(at) : textValue(tag, answer.subarray(at, at + length)));
    at += length;
  }
}

/** A name can come with its language in front (nameWithLanguage, 0x36): two lengths, two texts. */
function textValue(tag, bytes) {
  if (tag !== 0x36 && tag !== 0x35) return bytes.toString("utf8");
  return bytes.toString("utf8", 2 + bytes.readUInt16BE(0) + 2);
}

/** Every network print starts by connecting; only one that goes on connecting has a printer that isn't there. */
const CONNECTING_SECONDS = 30;

export function describeJob(job, now = Date.now() / 1000) {
  const state = STATES[job["job-state"]?.[0]];
  const told = [...(job["job-state-reasons"] || []), ...(job["job-printer-state-reasons"] || [])];
  const begun = job["time-at-processing"]?.[0];
  if (told.includes("connecting-to-device") && Number.isInteger(begun) && now - begun > CONNECTING_SECONDS) told.push("timed-out");
  // A printer's trouble belongs to a job that hasn't printed; a finished job has none.
  const reason = ["finished", "cancelled"].includes(state) ? undefined : REASONS.find(([pattern]) => told.some(item => pattern.test(item)))?.[1];
  const title = String(job["job-name"]?.[0] || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 255);
  return { ...(title && title !== "Withheld" ? { title } : {}), ...(state ? { state } : {}), ...(reason ? { reason } : {}) };
}

/** Map of a job's number to {title, state, reason}. */
export async function printJobDetails({ user = os.userInfo().username, socketPath = SOCKET, timeout = 5000 } = {}) {
  const body = getJobsRequest(user);
  const answer = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath, method: "POST", path: "/", timeout, headers: { Host: "localhost", "Content-Type": "application/ipp", "Content-Length": body.length } }, response => {
      const parts = []; let size = 0;
      response.on("data", part => { size += part.length; if (size > LIMIT_BYTES) request.destroy(Object.assign(new Error("The print system's answer is too long"), { code: "PRINT_JOBS_UNREADABLE" })); else parts.push(part); });
      response.on("error", reject);
      response.on("end", () => response.statusCode === 200 ? resolve(Buffer.concat(parts)) : reject(Object.assign(new Error("The print system refused the question"), { code: "PRINT_JOBS_REFUSED", status: response.statusCode })));
    });
    request.on("timeout", () => request.destroy(Object.assign(new Error("The print system does not answer"), { code: "PRINT_SYSTEM_UNAVAILABLE" })));
    request.on("error", reject);
    request.end(body);
  });
  return new Map(readJobsAnswer(answer).filter(job => job["job-id"]).map(job => [job["job-id"][0], describeJob(job)]));
}
