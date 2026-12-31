// What a terminal would end if it closed now: the program in the foreground of its tty, or a stopped
// one (vim after Ctrl+Z). A shell waiting at its prompt is nothing to ask about, also inside another
// shell; a job the person put in the background is not either, as in other terminals.
// terminal docs/usage.md, "Closing a tab or window".
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

/** The mark a Box terminal's programs carry in their environment: they are not our children. */
export const TERMINAL_MARK = "APPMAGE_TERMINAL";

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh"]);
const OPTIONS_WITH_VALUE = new Set(["--rcfile", "--init-file", "-o", "+o", "-O", "+O"]);
const NAME_MAX = 64;

/** The fields of /proc/<pid>/stat used here; the program's name in brackets may hold anything. */
function parseStat(text) {
  const open = text.indexOf("(");
  const end = text.lastIndexOf(")");
  if (open < 0 || end < 0) return null;
  const field = text.slice(end + 2).split(" ");
  return { pid: Number(text.slice(0, open)), comm: text.slice(open + 1, end), state: field[0], ppid: Number(field[1]),
    pgrp: Number(field[2]), sid: Number(field[3]), tpgid: Number(field[5]), start: Number(field[19]) };
}

async function readProcesses(proc) {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/u.test(name));
  const stats = await Promise.all(pids.map((pid) => readFile(path.join(proc, pid, "stat"), "utf8").then(parseStat, () => null)));
  return stats.filter((stat) => stat && !["Z", "X"].includes(stat.state));
}

async function commandLine(proc, pid) {
  const text = await readFile(path.join(proc, String(pid), "cmdline"), "utf8").catch(() => "");
  return text.split("\0").filter((part, index, all) => part || index < all.length - 1);
}

/** A shell started to be typed into (no script and no -c), and not busy with a loop of its own. */
function isIdleShell(process, argv) {
  if (process.state === "R" || !SHELLS.has(path.basename(argv[0] || process.comm).replace(/^-/u, ""))) return false;
  for (let index = 1; index < argv.length; index += 1) {
    if (OPTIONS_WITH_VALUE.has(argv[index])) { index += 1; continue; }
    if (!/^[-+]/u.test(argv[index]) || /^-[a-zA-Z]*c/u.test(argv[index])) return false;
  }
  return true;
}

const programName = (process, argv) =>
  (path.basename(argv[0] || "").replace(/^-/u, "") || process.comm).replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, NAME_MAX);

/** The program a process group runs, or null when it is only a shell at its prompt. */
async function programOf(proc, members) {
  const parents = new Set(members.map((member) => member.ppid));
  // A launcher (sudo, a sandbox) waits for what it started: the last one in the chain says what runs.
  const last = members.filter((member) => !parents.has(member.pid)).sort((a, b) => a.start - b.start || a.pid - b.pid);
  for (const process of last) {
    const argv = await commandLine(proc, process.pid);
    if (!isIdleShell(process, argv)) return programName(process, argv);
  }
  return null;
}

/** The first process of each marked terminal that leads its session. */
async function markedLeaders(proc, processes, ids) {
  const leaders = new Map();
  await Promise.all(processes.filter((process) => process.sid === process.pid).map(async (process) => {
    // Another person's process cannot be read, and is not ours.
    const environment = await readFile(path.join(proc, String(process.pid), "environ"), "utf8").catch(() => "");
    const id = environment.split("\0").find((entry) => entry.startsWith(`${TERMINAL_MARK}=`))?.slice(TERMINAL_MARK.length + 1);
    if (ids.has(id) && !(leaders.get(id)?.start <= process.start)) leaders.set(id, process);
  }));
  return leaders;
}

/**
 * @param {{id: string, helperPid: number, box?: boolean}[]} terminals
 * @returns {Promise<Map<string, string>>} id -> program, only for terminals that run one. "" when a program
 *   may be running but cannot be seen (a Box that is starting): the person is asked then too.
 */
export async function runningTerminalPrograms(terminals, { proc = "/proc" } = {}) {
  const running = new Map();
  if (!terminals.length) return running;
  const processes = await readProcesses(proc);
  const boxes = new Set(terminals.filter((terminal) => terminal.box).map((terminal) => terminal.id));
  const marked = boxes.size ? await markedLeaders(proc, processes, boxes) : new Map();
  for (const { id, helperPid, box } of terminals) {
    const leader = box ? marked.get(id) : processes.find((process) => process.ppid === helperPid && process.sid === process.pid);
    if (!leader) {
      if (box) running.set(id, "");
      continue;
    }
    const session = processes.filter((process) => process.sid === leader.pid);
    const stopped = session.filter((process) => ["T", "t"].includes(process.state));
    const groups = new Set([leader.tpgid, ...stopped.map((process) => process.pgrp)].filter((group) => group > 0));
    for (const group of groups) {
      const members = processes.filter((process) => process.pgrp === group);
      const program = members.length ? await programOf(proc, members) : null;
      if (program !== null) { running.set(id, program); break; }
    }
  }
  return running;
}
