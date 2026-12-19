export class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message = "Bad request") =>
  new GatewayError(400, "BAD_REQUEST", message);
export const unauthorized = (message = "Authentication required") =>
  new GatewayError(401, "UNAUTHORIZED", message);
export const forbidden = (message = "Forbidden") =>
  new GatewayError(403, "FORBIDDEN", message);
export const notFound = (message = "Not found") =>
  new GatewayError(404, "NOT_FOUND", message);
export const runtimeUnavailable = (message = "Session runtime is restarting") =>
  new GatewayError(503, "RUNTIME_UNAVAILABLE", message);

export function gatewayErrorResponse(error) {
  const known = error instanceof GatewayError;
  const status = known ? error.status : 502;
  const code = known ? error.code : "UPSTREAM_UNAVAILABLE";
  const message = known ? error.message : "Upstream runtime unavailable";
  return Response.json({ error: { code, message } }, {
    status,
    headers: status === 401 ? { "www-authenticate": "Bearer" } : undefined,
  });
}
