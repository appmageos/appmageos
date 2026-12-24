// Which program opened a connection on the session's own sockets, as the kernel says it (SO_PEERCRED).
// A page comes through the gateway, which runs as its own account; every other caller is a program.
import { readFile } from "node:fs/promises";

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const MAX_ANCESTORS = 64;
const AGENT_ACTORS = new Set(["assistant", "automation"]);
let libc = null;

/** {pid, uid} of the program at the other end of this unix socket, or null when it can't be read. */
export async function peerOf(fd, { load = () => import("bun:ffi") } = {}) {
  if (!Number.isInteger(fd) || fd < 0) return null;
  try {
    const { dlopen, FFIType, ptr } = await load();
    libc ||= dlopen("libc.so.6", { getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
    const credentials = new Int32Array(3); // struct ucred: pid, uid, gid
    const length = new Uint32Array([credentials.byteLength]);
    if (libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(credentials), ptr(length)) !== 0) return null;
    return credentials[0] > 0 ? { pid: credentials[0], uid: credentials[1] } : null;
  } catch {
    return null;
  }
}

/**
 * "assistant" or "automation" when that program, or one that started it, carries the mark which the
 * Assistant's terminals and commands are started with (APPMAGE_ACTOR); else null. A command that
 * clears the mark for what it runs is still a child of the marked one.
 */
export async function actorOfProgram(pid, { procRoot = "/proc", stopAt = process.pid } = {}) {
  for (let step = 0, current = pid; step < MAX_ANCESTORS && current > 1 && current !== stopAt; step += 1) {
    const environment = await readFile(`${procRoot}/${current}/environ`, "utf8").catch(() => "");
    const mark = environment.split("\0").find((entry) => entry.startsWith("APPMAGE_ACTOR="))?.slice("APPMAGE_ACTOR=".length);
    if (AGENT_ACTORS.has(mark)) return mark;
    const stat = await readFile(`${procRoot}/${current}/stat`, "utf8").catch(() => "");
    // "pid (name) state parent ...": the name may hold spaces and brackets.
    current = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 0;
  }
  return null;
}

/**
 * What the kernel adds to a caller's identity: `page` (it is one of the person's own surfaces, not a
 * program), and `actor` when the Assistant or an automation started the program. Without a gateway
 * account (a developer's run outside the image) the caller's own `localProgram` decides. With one, a
 * caller the kernel does not name is no page (and the log says so). On a development image a program
 * that nothing marks counts as the person, for tests.
 */
export async function callerFacts(identity, fd, { gatewayUser = null, uid = process.getuid?.(), developmentImage = false, peer = peerOf, actorOf = actorOfProgram, log = null } = {}) {
  const from = gatewayUser ? await peer(fd) : null;
  if (gatewayUser && !from) {
    log?.warn?.("The kernel did not say which program opened a connection; it does not count as one of the person's surfaces");
    return { page: false };
  }
  const page = identity.localProgram !== true && (from ? from.uid !== uid && from.uid !== 0 : true);
  if (page) return { page: true };
  const actor = from ? await actorOf(from.pid) : null;
  return { page: developmentImage && !actor, ...(actor ? { actor } : {}) };
}
