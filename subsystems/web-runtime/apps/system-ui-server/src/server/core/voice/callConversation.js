/** Why such a call ended. Nothing of it is remembered for the next one. */
export const CONVERSATION_DELETED = "conversation-deleted";

/**
 * A voice session joins the conversation its words are stored in: deleting that conversation stops the call, wherever
 * it was started (this window, another one, the phone). Fails when the conversation is already deleted.
 * @param {object} appServer
 * @param {{ context?: { threadId?: string }, stop: (reason?: string) => Promise<void>, engine?: object }} session
 * @returns {Promise<() => void>} leaves it again
 */
export async function joinConversation(appServer, session) {
  const agent = await Promise.resolve(appServer.getService?.("AIAgentService")).catch(() => null);
  return (await agent?.voiceCallStarted?.(session.context?.threadId || "avatar-live", session)) || (() => {});
}
