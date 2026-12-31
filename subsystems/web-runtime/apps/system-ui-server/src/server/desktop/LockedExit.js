// May this session end while its screen is locked? (session-end.md, "On a locked screen")
//
// Anybody can stand at a lock screen, so signing out, restarting and shutting down are done there only when nothing
// can be lost: nothing is running and no open window can hold unsaved work. One "yes, something is going on" refuses,
// and so does a question that gets no answer. The person at the screen hears one sentence in every case; which
// question refused is written to the journal only.

import { isPersonUid } from "../helpers/person-uid.js";

/** The answer in every refused case, word for word: it doesn't tell a stranger what is going on. */
export const LOCKED_EXIT_SENTENCE = "There is unsaved or unfinished work here. Unlock first.";
export const LOCKED_EXITS = Object.freeze(["logout", "reboot", "poweroff"]);
export const LOCKED_EXIT_TIMEOUT_MS = 5000;

/**
 * Our own apps that keep nothing a closed window would lose. Every other window counts as unsaved work: Linux, Wine
 * and Android programs can't tell us, and our editors don't yet. An app is added here only after a look at what it
 * holds before it is saved.
 */
const NOTHING_TO_LOSE = new Set(["org.appmage.Calculator", "org.appmage.Files", "org.appmage.Media", "org.appmage.Settings", "org.appmage.TaskManager"]);

/**
 * The app a window belongs to. Our own apps are windows of the shell, so the compositor names the shell for all of them;
 * there the app is the one that the shell itself wrote behind the title. `appId` is not used: it may be a guess.
 */
const appOf = (window) => window.shellAppId || window.nativeAppId;

const ENDED_CALL = new Set(["ENDED", "FAILED"]);
const RUNNING_JOB = new Set(["pending", "running"]);
/** Root1's update states in which nothing is being written. A new or missing one counts as busy. */
const QUIET_UPDATE = new Set(["IDLE", "AVAILABLE", "WAITING_FOR_POLICY", "READY_TO_RESTART", "TRIAL_BOOT", "SUCCESS", "REVERTED", "FAILED", "CANCELLED"]);

/**
 * The questions, each true when something is going on. `service(name)` gives a service, `login()` logind's manager,
 * `sessionClass(path)` what kind of session one is.
 * @returns {Record<string, () => Promise<boolean>>}
 */
export function lockedExitQuestions(action, { service, login, sessionClass, uid = process.getuid?.() }) {
  // Plugged-in disks get their last data first. Writing it is an activity itself, so that question waits for it: a disk
  // that is done in time doesn't refuse, one that needs longer or did not take its data does.
  const written = Promise.resolve().then(() => service("RemovableMediaService")).then((media) => media.writeOut());
  written.catch(() => {}); // "disk" says so
  const questions = {
    activity: async () => { await written.catch(() => {}); return (await service("SessionEndService")).list().length > 0; },
    disk: async () => { await written; return false; },
    window: async () => (await (await service("DesktopWindowService")).listOpenWindows()).some((window) => !NOTHING_TO_LOSE.has(appOf(window))),
    // Jobs of Root1: installs, disk work, backups. `strict` throws when the list can't be read.
    job: async () => (await (await service("RootJobService")).listTasks({ strict: true })).some((job) => RUNNING_JOB.has(job.status)),
    // Copies, downloads and other tasks of this session.
    task: async () => (await service("TaskRunnerService")).listTasks().some((task) => !task.endTime && !["completed", "failed", "cancelled", "done", "error"].includes(task.status)),
    update: async () => !QUIET_UPDATE.has((await (await service("OSUpdateService")).getStatus())?.state),
    install: async () => (await service("DesktopSessionService")).installRunning(),
    call: async () => (await service("VoipService")).listCalls().some((call) => !ENDED_CALL.has(call.state)),
    remote: async () => (await (await service("PowerService")).countRemoteSessions()) > 0,
    machine: async () => (await (await service("org.appmage.Machines::MachinesService")).runningNow()).length > 0,
  };
  if (action !== "logout") {
    // Signing out touches this account only. The computer itself may also be in use by somebody else.
    // The same person's text console or SSH session is a second one too; a user manager is nobody's session.
    questions.people = async () => {
      const people = (await (await login()).ListSessions()).filter(([, owner]) => isPersonUid(owner));
      const classes = await Promise.all(people.map(([, , , , path]) => sessionClass(path)));
      const here = people.filter((_, index) => /^user(?:-|$)/u.test(classes[index]));
      return here.length > 1 || here.some(([, owner]) => Number(owner) !== uid);
    };
    questions.held = async () => (await (await login()).ListInhibitors()).some(([what, , , mode]) => ["block", "block-weak"].includes(mode) && String(what).split(":").includes("shutdown"));
  }
  return questions;
}

/** The name of a question that was answered with yes or not at all, or null when the session may end. */
export async function lockedExitRefusal(questions, { timeoutMs = LOCKED_EXIT_TIMEOUT_MS } = {}) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, "no answer"); });
  const asked = Object.entries(questions).map(async ([name, ask]) => {
    const answer = await Promise.race([Promise.resolve().then(ask).catch(() => "no answer"), late]);
    return answer === false ? null : answer === true ? name : `${name}: no answer`;
  });
  try { return (await Promise.all(asked)).find(Boolean) || null; } finally { clearTimeout(timer); }
}
