const ROOT_ERROR = "org.appmage.Root1.Error.";
/** After these nobody knows whether root did it: the request was sent and no answer came back. */
const NO_ANSWER = new Set(["NoReply", "Timeout", "TimedOut", "Disconnected"]);

/**
 * What the session agent answered to a request for Root1: the result, or an error with `type`, the name of the
 * reason, as a direct call on the system bus has it. The reason is in `type` only: Root1's text never holds it,
 * so nothing may look for it there.
 */
export function agentAnswer(response, domain) {
  let envelope;
  try { envelope = JSON.parse(String(response).trim()); } catch { throw agentLost(domain, "the session privilege agent gave no answer"); }
  if (envelope.ok) return JSON.parse(envelope.result);
  throw failure(domain, envelope.error || "session privilege agent rejected operation", envelope.code);
}

/** The connection to the agent ended or ran out of time after the request was sent. */
export const agentLost = (domain, said) => failure(domain, said, "NoReply");

function failure(domain, said, reason) {
  return Object.assign(new Error(domain ? `${domain} operation failed: ${said}` : said), reason ? { type: `${ROOT_ERROR}${reason}` } : {});
}

/** The reason without its prefix ("LastAdministrator"), or "" when the error has none. */
export const rootReason = (error) => String(error?.type || "").split(".").pop();

export const withoutAnswer = (error) => NO_ANSWER.has(rootReason(error));
