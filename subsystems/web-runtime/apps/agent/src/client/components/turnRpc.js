// A turn RPC (AiAgentRpc.chat / resumeToolApproval) resolves only when the whole turn is done,
// which can be longer than the client's RPC deadline (60 s). Its timing out does not stop the
// turn on the server: the reply stays pending and the periodic reconcile picks it up, instead
// of "(error) ... timed out after 60000 ms" (2026-12-04, approving on the voice card).

/** True when the call only ran out of client time; the turn may still be running. */
export function turnRpcTimedOut(err) {
  return err?.name === "RpcTimeoutError" || err?.code === "RPC_TIMEOUT" || /timed out after \d+ ?ms/u.test(String(err?.message || ""));
}

/**
 * Whether a turn is still running for this window: its RPC is in flight, or the RPC ran out of client time and the
 * reply it streams into is still open (`streaming`). The composer shows Stop for both; with only the RPC flag, a
 * turn past 60 s looked finished once its first progress text arrived (s09d on a test VM, 2026-12-11: the Stop button and
 * the pending bubble went while the render went on, and the take moved on with the video unmade).
 */
export function turnRunning({ sending, streaming } = {}) {
  return Boolean(sending || streaming);
}

/** Whether a resolved approval request (agent:approval-resolved) closes the card this window
 * holds. Matched by the request's id, not the open conversation: after a call the window is
 * back on another conversation, and the Voice conversation's card must still go (2026-12-04,
 * a closed request reappeared on the next wake). */
export function closesHeldApproval(held, request, { sending = false } = {}) {
  return Boolean(held && request?.id && held.id === request.id && !sending);
}
