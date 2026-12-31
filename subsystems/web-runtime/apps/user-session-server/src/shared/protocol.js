export const PROTOCOL_VERSION = 1;

export const MessageType = Object.freeze({
  REQUEST: "request",
  RESULT: "result",
  ERROR: "error",
  EVENT: "event",
  SUBSCRIBE: "subscribe",
  UNSUBSCRIBE: "unsubscribe",
  CANCEL: "cancel",
  PING: "ping",
  PONG: "pong",
});

export const DEFAULT_LIMITS = Object.freeze({
  maxMessageBytes: 16 * 1024 * 1024,
  // Lists, objects and single values together in one call of an installed app.
  maxAppCallValues: 100_000,
  maxPendingRequests: 128,
  maxSubscriptions: 256,
  maxBufferedBytes: 32 * 1024 * 1024,
  requestTimeoutMs: 30_000,
});

export function requestEnvelope(id, method, params = {}) {
  return { v: PROTOCOL_VERSION, type: MessageType.REQUEST, id, method, params };
}

export function resultEnvelope(id, result) {
  return { v: PROTOCOL_VERSION, type: MessageType.RESULT, id, result };
}

export function errorEnvelope(id, error) {
  return {
    v: PROTOCOL_VERSION,
    type: MessageType.ERROR,
    id: id ?? null,
    error: {
      code: error?.code || "INTERNAL_ERROR",
      message: error?.expose === false ? "Internal server error" : error?.message || "Internal server error",
      // How long to wait before asking again, for a caller that shows it.
      ...(Number.isFinite(error?.retryAfterSeconds) ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      ...(error?.details === undefined ? {} : { details: error.details }),
    },
  };
}

export function eventEnvelope(topic, sequence, data) {
  return { v: PROTOCOL_VERSION, type: MessageType.EVENT, topic, sequence, data };
}

export function encodedByteLength(value) {
  return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;
}

export function parseClientMessage(raw, limits = DEFAULT_LIMITS) {
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  if (encodedByteLength(text) > limits.maxMessageBytes) {
    throw protocolError("PAYLOAD_TOO_LARGE", "Message exceeds the configured payload limit");
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    throw protocolError("INVALID_JSON", "Message is not valid JSON");
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw protocolError("INVALID_MESSAGE", "Message must be an object");
  }
  if (message.v !== PROTOCOL_VERSION) {
    throw protocolError("UNSUPPORTED_PROTOCOL", `Protocol version ${message.v} is unsupported`);
  }
  if (typeof message.type !== "string") {
    throw protocolError("INVALID_MESSAGE", "Message type is required");
  }
  return message;
}

export function protocolError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  error.expose = true;
  return error;
}
