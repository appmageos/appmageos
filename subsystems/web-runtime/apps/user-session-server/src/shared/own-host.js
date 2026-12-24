// Every HTTP listener answers only for its own names (AGENTS.md §9.A). A website's own domain that
// resolves to this computer must never become a second name for a local service.

/** This computer's names, for a listener on the loopback interface. */
export const LOOPBACK_NAMES = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

/** { name, port } of a Host header, lower case; null when it is missing or not a plain host. */
export function hostAndPort(header) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d+))?$/u.exec(String(header || "").toLowerCase());
  return match ? { name: match[1], port: Number(match[2] || 80) } : null;
}

/** Whether a node:http request was sent to this listener by one of `names`, on the port it came in on. */
export function isForThisListener(req, names = LOOPBACK_NAMES) {
  const host = hostAndPort(req.headers.host);
  return Boolean(host) && names.includes(host.name) && host.port === req.socket.localPort;
}

/** Answers 404 to a request under any other name; true when it did. */
export function refuseOtherHosts(req, res, names) {
  if (isForThisListener(req, names)) return false;
  res.writeHead(404, { "cache-control": "no-store" }).end();
  return true;
}
