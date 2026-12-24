// Which client files call RPC methods the agent catalogue hides from the Assistant (agent: false),
// and whether those files mark their controls human-only (os-ui-controller.md, Human-only
// controls). Used by human-only-controls.test.js; a pure scan, no I/O of its own.

/** RPC ids ("Class.method") called in one client source, out of `hidden`. */
export function hiddenRpcCalls(source, hidden) {
  const calls = new Set();
  // Full names: rpc("AccountSyncRpc.approveKeyRequest", ...).
  for (const match of source.matchAll(/["'`]([A-Z]\w+Rpc)\.(\w+)["'`]/g)) {
    const id = `${match[1]}.${match[2]}`;
    if (hidden.has(id)) calls.add(id);
  }
  // A per-class helper, rpc(method) { return shell.rpc(`AccountSyncRpc.${method}`) }, called with
  // the short name: rpc("approveKeyRequest").
  for (const prefix of source.matchAll(/`([A-Z]\w+Rpc)\.\$\{/g)) {
    for (const short of source.matchAll(/\brpc\(\s*["'](\w+)["']/g)) {
      const id = `${prefix[1]}.${short[1]}`;
      if (hidden.has(id)) calls.add(id);
    }
  }
  return [...calls].sort();
}

/** Whether a source marks controls human-only (the attribute, or a humanOnly declaration). */
export function marksHumanOnly(source) {
  return /data-human-only|humanOnly:\s*true/.test(source);
}

/**
 * Problems for one file: a human-gate RPC called from a file with no human-only mark, and an
 * agent: false RPC that is neither a human gate nor explained as not being a person's control.
 */
export function humanOnlyProblems(file, source, { hidden, humanGates, notControls }) {
  const problems = [];
  for (const id of hiddenRpcCalls(source, hidden)) {
    if (humanGates.has(id)) {
      if (!marksHumanOnly(source)) problems.push(`${file}: calls ${id} (the person's approval) but marks no control data-human-only`);
    } else if (!notControls.has(id)) {
      problems.push(`${file}: calls ${id}, hidden from the Assistant (agent: false). If a person's press reaches it, mark the control data-human-only and add it to HUMAN_GATES; otherwise add it to NOT_A_PERSONS_CONTROL with why.`);
    }
  }
  return problems;
}

/**
 * A place in a client file that answers an Assistant approval: the RPC itself, a notification's action
 * (which may be that answer), or the callback a card of the timeline or the voice pill hands the answer to.
 */
const ANSWERS = /["'`](?:AiAgentRpc\.(?:answerApproval|resumeToolApproval)|NotificationRpc\.invokeAction)["'`]|\.resolveApproval\(|\.on(?:Approve|Deny)\b/u;
const MARK = /\bdata-human-only\b/u;

/**
 * Problems of one file: it answers an approval but does not say which of its controls does (`places`), a control
 * named there is gone, or one of them is drawn without the mark. A place is { control, group? }: `control`
 * matches each control as it is written in the source; the mark is in that text, or in the nearest `group` before it.
 */
export function approvalAnswerProblems(file, source, places) {
  const code = source.replace(/^\s*(?:\/\/|\*|\/\*).*$/gmu, "");
  if (!ANSWERS.test(code)) return places ? [`${file}: answers no approval any more; take it out of APPROVAL_CONTROLS`] : [];
  if (!places) return [`${file}: answers an Assistant approval. Mark its controls data-human-only and add them to APPROVAL_CONTROLS`];
  if (typeof places === "string") return []; // it draws no control itself; the text says who does
  return places.flatMap(({ control, group }) => {
    const found = [...source.matchAll(new RegExp(control, "gu"))];
    if (!found.length) return [`${file}: has no control ${control}; correct APPROVAL_CONTROLS`];
    const groups = group ? [...source.matchAll(new RegExp(group, "gu"))] : [];
    return found.filter((match) => !MARK.test(match[0]) && !MARK.test(groups.findLast((g) => g.index < match.index)?.[0] ?? ""))
      .map((match) => `${file}: ${match[0].slice(0, 80)} answers an approval without data-human-only`);
  });
}
