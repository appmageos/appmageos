// Which windows an agent is working in, by the window's connection.
//
// An agent's click or command runs inside the page, so the requests that follow come from the page and not from the
// agent. The session marks a window when it hands an agent's operation to it (UiControllerService); from then on what the
// window asks for counts as the agent's. The person takes the window back with their next real click or key: the page then
// names the turn it ended (client core/PageActor.js). A page that names none, or an older one, stays with the agent.
const windows = new Map();

/**
 * An agent's operation goes to the window on this connection. `turn` is this operation, `task` the conversation it is for,
 * `agreed`: a person said yes to it on its card (core/asks-person.js), which covers what the window does for it until it ends.
 */
export function agentTakes(socketId, turn, task, { agreed = false } = {}) { if (socketId && turn) windows.set(String(socketId), { turn: String(turn), task: String(task || turn), agreed }); }

/** The operation has ended: the yes to it covers nothing that comes later. The window stays the agent's. */
export function agentStepEnded(socketId, turn) { const agent = windows.get(String(socketId)); if (agent?.turn === String(turn)) agent.agreed = false; }

/** Whether what this window asks for now belongs to an operation that a person said yes to. */
export const personAgreedHere = (socketId) => windows.get(String(socketId))?.agreed === true;

/** The window is gone. */
export function forgetWindow(socketId) { windows.delete(String(socketId)); }

/** The agent's task a request of this window belongs to, or null when it is the person's own. */
export function agentTaskOf(socketId, endedTurn) {
  const agent = windows.get(String(socketId));
  return !agent || endedTurn === agent.turn ? null : agent.task;
}
