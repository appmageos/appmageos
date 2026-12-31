// How a review of an app counts what isn't simply open to the Assistant (tests/qualification.json, operationInventory):
//
//   jobs[]             "asksPerson": true on a job whose operation asks a person each time (core/asks-person.js), or the
//                      method's id when the job is an os command. Such a job is covered like any other: a command, the
//                      card (the operation's own declaration) and a test.
//   unsupportedJobs[]  "closed": "question" | "secret" | "inner" with "methods": [...]. No job of the Assistant: the answer
//                      to a question put to the person, a secret's value, a step of our own pages. Believed only when the
//                      code says the same (agent: false, closed: "..."), so there is no second list. A question that
//                      a page asks itself names its button instead: "control": { "file", "id" }.
//
// Everything else that has no way for the Assistant blocks the app.
import { CLOSED_FOR } from "./closed-for.mjs";

const wordy = (text) => typeof text === "string" && text.trim().split(/\s+/u).length >= 5;

/** What is wrong with what a job says about asking a person. `contract`: the operation it runs, as the catalogue has it. */
export function askedProblems(job, contract, methods = []) {
  const said = job.asksPerson;
  if (typeof said === "string") {
    if (job.execution?.kind !== "command") return [`${job.id}: asksPerson names a method only for an os command; otherwise it is true`];
    return methods.find((one) => one.id === said)?.asksPerson ? [] : [`${job.id}: ${said} asks nobody (asksPerson on the method)`];
  }
  if (said !== undefined && said !== true) return [`${job.id}: asksPerson is true or a method's id`];
  if (said && !contract?.asksPerson) return [`${job.id}: its operation asks nobody (asksPerson on the operation)`];
  return contract?.asksPerson && !contract.asksPersonWhen && !said ? [`${job.id}: its operation asks a person each time; say so with asksPerson, and test the card`] : [];
}

/** "control": { "file", "id" }: a button of a page that only a person can press (data-human-only on that very button). */
function controlProblems({ id, closed, control }, readText) {
  if (closed !== "question") return [`${id}: a control is only for a question that a page asks`];
  let text = "";
  try { text = readText?.(control.file) || ""; } catch { /* said below */ }
  const tag = [...text.matchAll(/<button\b[^>]*>/gu)].map(([one]) => one).find((one) => one.includes(`id="${control.id}"`));
  return tag?.includes("data-human-only") ? [] : [`${id}: ${control.file} has no button ${control.id} that only a person can press (data-human-only)`];
}

/** What is wrong with an entry that says why something is no job of the Assistant. */
export function closedProblems(entry, methods = [], readText = null) {
  const problems = [];
  if (!Object.hasOwn(CLOSED_FOR, entry.closed)) problems.push(`${entry.id}: closed is one of ${Object.keys(CLOSED_FOR).join(", ")}`);
  if (!wordy(entry.reason)) problems.push(`${entry.id}: the reason says in words why this is no job of the Assistant`);
  if (entry.control) return [...problems, ...controlProblems(entry, readText)]; // a question our page asks itself, with no method behind it
  if (!Array.isArray(entry.methods) || !entry.methods.length) problems.push(`${entry.id}: the methods it speaks of are missing`);
  for (const id of entry.methods || []) {
    const method = methods.find((one) => one.id === id);
    if (!method) problems.push(`${entry.id}: there is no method ${id}`);
    else if (method.agent !== false || method.closed !== entry.closed) problems.push(`${entry.id}: ${id} is not closed as "${entry.closed}" in its own declaration`);
  }
  return problems;
}
