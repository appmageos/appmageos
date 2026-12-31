// Microsoft on this computer for tests: the sign-in service and Graph over real HTTP. Nothing leaves the computer.
// Mail and Calendar add their own routes: ms.route("GET", /^me\/events\/([^/]+)$/, ({ match, url, headers, json }) => ({ json: … })).
import http from "node:http";

export async function fakeMicrosoft() {
  const routes = [], planned = [], sockets = new Set();
  const ms = { requests: [], accessToken: "good", refreshToken: "r1", renewals: 0, revoked: false, me: { id: "u1", mail: "me@example.test", userPrincipalName: "me@example.test", displayName: "Me" } };

  /** `place`: the path below v1.0, decoded. The handler returns { status, json, body, headers } (or a promise of it); undefined means 404. */
  ms.route = (method, place, handler) => { routes.unshift({ method, place, handler }); };
  /** The next request that fits is answered so once: { method, place, status, json, headers }, or { drop: true } to cut the connection, or { after: true, drop: true } to do the work first. */
  ms.next = (plan) => { planned.push(plan); };
  /** Points a MicrosoftProvider here, with an app registration. */
  ms.connect = (provider) => { Object.assign(provider, { clientId: "test-app", loginUrl: `${ms.origin}/login`, graphUrl: `${ms.origin}/v1.0` }); return provider; };
  ms.credentials = () => ({ accessToken: ms.accessToken, refreshToken: ms.refreshToken, expiresAt: Date.now() + 3_600_000, email: ms.me.mail });
  /** The access token runs out: the next request with the old one gets a 401. */
  ms.expire = () => { ms.accessToken = `good${ms.renewals + 2}`; };

  const tokens = (form) => {
    const refused = (error, words) => ({ status: 400, json: { error, error_description: words } });
    if (form.get("client_id") !== "test-app") return refused("unauthorized_client", "AADSTS700016: Application not found");
    if (form.has("client_secret")) return refused("invalid_client", "AADSTS700025: Client is public so no client_secret should be presented");
    if (ms.revoked || (form.get("grant_type") === "refresh_token" && form.get("refresh_token") !== ms.refreshToken)) return refused("invalid_grant", "AADSTS700082: The refresh token has expired");
    ms.renewals += 1;
    ms.accessToken = `good${ms.renewals + 1}`;
    ms.refreshToken = `r${ms.renewals + 1}`;
    return { json: { access_token: ms.accessToken, expires_in: 3600, token_type: "Bearer", ...(/\boffline_access\b/u.test(form.get("scope") || ms.scope || "") ? { refresh_token: ms.refreshToken } : {}) } };
  };
  ms.route("GET", /^me$/u, () => ({ json: ms.me }));

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks), url = new URL(req.url, "http://localhost"), text = body.toString();
    const place = decodeURIComponent(url.pathname.replace(/^\/v1\.0\//u, ""));
    const asked = { method: req.method, place, url, headers: req.headers, body, text, json: null };
    if (/json/u.test(req.headers["content-type"] || "")) asked.json = JSON.parse(text || "null");
    ms.requests.push(asked);
    const at = planned.findIndex((p) => (!p.method || p.method === req.method) && (!p.place || p.place.test(place))), plan = at < 0 ? null : planned.splice(at, 1)[0];
    if (plan?.drop && !plan.after) return req.socket.destroy();
    let answer = plan && !plan.after ? plan : null;
    if (!answer && url.pathname === "/login/token") answer = tokens(new URLSearchParams(text));
    if (!answer && url.pathname.startsWith("/upload/") && ms.upload) answer = await ms.upload(asked); // an address that is its own permission
    if (!answer && url.pathname.startsWith("/v1.0/")) {
      if (req.headers.authorization !== `Bearer ${ms.accessToken}`) answer = { status: 401, json: { error: { code: "InvalidAuthenticationToken", message: "Lifetime validation failed, the token is expired." } } };
      else for (const r of routes) {
        const match = r.method === req.method && r.place.exec(place);
        if (match && (answer = await r.handler({ ...asked, match }))) break;
      }
    }
    if (plan?.drop) return req.socket.destroy();
    answer ||= { status: 404, json: { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } } };
    res.writeHead(answer.status || 200, { ...(answer.json ? { "content-type": "application/json" } : {}), ...answer.headers });
    res.end(answer.json ? JSON.stringify(answer.json) : answer.body);
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  ms.origin = `http://127.0.0.1:${port}`;
  const stop = () => { for (const s of sockets) s.destroy(); return new Promise((resolve) => { server.close(resolve); }); };
  /** Nothing answers any more until back(). */
  ms.down = stop;
  ms.back = () => new Promise((resolve) => { server.listen(port, "127.0.0.1", resolve); });
  ms.close = async () => { if (server.listening) await stop(); };
  return ms;
}
