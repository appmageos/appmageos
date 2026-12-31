// AskAgain -- Retry and Regenerate: the last question of a conversation is answered again, in its place.
//
// The question is stored once. Its earlier attempt (the question, what the person added while it was worked on, the
// steps and the answer) is taken out and the question runs again, with what the person added. Rules:
//  - a question the server never received (no connection when it was sent) runs as an ordinary message;
//  - Retry of a question that was answered after all returns that answer, nothing runs;
//  - when the conversation went on meanwhile, nothing is taken out and nothing runs;
//  - an answer the person had comes back when the new attempt fails.
//  - a changing step the earlier attempt did, or may have done, is not repeated without the person's yes: the tool loop
//    asks for it whatever the profile allows (AgentToolLoop.guardRepeats). The model is told of the steps as well.
import { stepFingerprint } from "./TurnProgress.js";

/** Outcomes after which a step has, or may have, taken effect. */
const TOOK_EFFECT = new Set(["executed", "interrupted", "running"]);

/** A row that belongs to the attempt before it, not to a new question. */
const partOfAttempt = (m) => m?.role !== "user" || m.steered || m.harnessNote || m.resumed || m.earlierAttempt;
/** Something a person asked here (not a wake-up, another program's words or a hidden note). */
const isQuestion = (m) => m?.role === "user" && !m.source && !m.harnessNote && !m.steered && !m.resumed && (!m.wakeKind || m.wakeKind === "user") && typeof m.content === "string";
const isAnswer = (m) => m?.role === "assistant" && !m.error && !m.interrupted && Boolean(String(m.content || "").trim());

/** The steps a stored row holds: a reply's, a failure's or an earlier attempt's. */
const stepsIn = (m) => (m?.earlierAttempt ? m.steps || [] : (m?.toolActivity || []).filter((step) => step?.toolName && step.outcome)
  .map((step) => ({ description: String(step.description || step.toolName).slice(0, 300), outcome: step.outcome })));
/** The identities of those that took effect, or may have. */
const doneIn = (m) => [...(m?.done || []), ...(m?.moreSteps || []), ...(m?.toolActivity || []).filter((step) => step?.toolName && TOOK_EFFECT.has(step.outcome))
  .map((step) => step.fp || (step.args === undefined ? null : stepFingerprint(step.toolName, step.args)))].filter(Boolean);
const attemptOf = (messages) => ({ steps: messages.flatMap(stepsIn).slice(-60), done: [...new Set(messages.flatMap(doneIn))] });

/**
 * What `rows` ([{ seq, message }], the end of the conversation) hold of the question named by its message id or its place.
 * @returns {{ state: "missing"|"moved"|"found", fromSeq?: number, text?: string, answer?: object|null, steps?: object[], done?: string[] }}
 */
export function findQuestion(rows, { messageId = null, seq = null } = {}) {
  const at = rows.findLastIndex((row) => isQuestion(row.message) && (messageId ? row.message.messageId === messageId : row.seq === seq));
  if (at < 0) return { state: "missing" };
  const later = rows.slice(at + 1).map((row) => row.message);
  if (!later.every(partOfAttempt)) return { state: "moved" };
  const added = later.filter((m) => m.role === "user" && m.steered && !m.source).map((m) => m.content);
  const before = rows[at - 1];
  return {
    state: "found",
    fromSeq: before?.message.earlierAttempt ? before.seq : rows[at].seq,
    text: [rows[at].message.content, ...added].join("\n\n"),
    answer: later.findLast(isAnswer) || null,
    ...attemptOf([...(before?.message.earlierAttempt ? [before.message] : []), ...later]),
  };
}

/** What the model is told of the attempt that was taken out. Marked as not the person's words: a step can name what a page or a file said. */
export function earlierAttemptNote({ steps, done = [] }, { failedAfter = false } = {}) {
  if (!steps.length && !done.length) return null;
  const list = steps.map((s) => `- ${s.description} (${s.outcome})`).join("\n");
  return { role: "user", source: "earlier-attempt", earlierAttempt: true, steps, done, timestamp: Date.now(),
    content: failedAfter ? `[The person asked for that answer again. The new attempt failed after these steps:\n${list}]`
      : `[The person asks for the next message again. An earlier attempt already ran these steps; do not repeat one that changed something, read back its result first:\n${list}]` };
}

/**
 * @param {{ store: object, threadId: string, text: string, retry: { messageId?: string, seq?: number, regenerate?: boolean },
 *   run: (text: string, done?: string[]) => Promise<object>, log?: object }} options `text`: the message as the window has it, used when it was never stored
 */
export async function askAgain({ store, threadId, text, retry, run, log = null }) {
  const found = findQuestion(await store.lastRows(threadId), retry);
  if (found.state === "missing") return retry.messageId ? run(text) : { type: "notReplaced", reason: "moved" };
  if (found.state === "moved") return { type: "notReplaced", reason: "moved" };
  if (!retry.regenerate && found.answer) return { type: "message", message: found.answer };
  const note = earlierAttemptNote(found);
  const taken = await store.takeBack(threadId, found.fromSeq, note ? [note] : []);
  const putBack = async () => {
    if (!found.answer) return false;
    // What the failed attempt did stays known, or the next one would do it again.
    const failed = (await store.lastRows(threadId)).filter((row) => row.seq >= found.fromSeq && !row.message.earlierAttempt).map((row) => row.message);
    const did = earlierAttemptNote(attemptOf(failed), { failedAfter: true });
    await store.putBack(threadId, found.fromSeq, taken, did ? [did] : []);
    return true;
  };
  let result;
  try {
    result = await run(found.text, found.done);
  } catch (error) {
    await putBack().catch((e) => log?.warn?.("AskAgain: the earlier answer could not be put back", { threadId, error: e?.message }));
    throw error;
  }
  const failed = result?.type === "message" && (result.message?.error || (result.message?.stopped && !String(result.message.content || "").trim()));
  if (failed && await putBack()) return { type: "notReplaced", reason: "failed", message: result.message };
  return result;
}
