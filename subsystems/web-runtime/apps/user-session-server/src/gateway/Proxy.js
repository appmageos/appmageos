import { forwardHeaders } from "./SessionRouter.js";

export async function proxyUnix(request, socket, identity, pathname = null) {
  const source = new URL(request.url);
  if (pathname !== null) source.pathname = pathname;
  const target = `http://appmage.local${source.pathname}${source.search}`;
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const response = await fetch(target, {
    unix: socket,
    method: request.method,
    headers: forwardHeaders(request, identity),
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  });
  const headers = new Headers(response.headers);
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) headers.delete(name);
  headers.set("x-appmage-gateway", "1");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
