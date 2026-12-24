import { expect, test } from "bun:test";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";

test("media reads are authenticated and delegated to the user's filesystem namespace", async () => {
  const identity = { uid: "953", socket: "/run/session.sock" };
  let forwarded;
  const gateway = new GatewayServer({
    coreAssets: "/tmp/unused-assets", loginAssets: "/tmp/unused-assets",
    registry: {}, sessions: { resolve: async () => identity },
    proxy: async (request, socket, owner) => {
      forwarded = { request, socket, owner };
      return new Response("video", { status: 206 });
    },
  });
  const request = new Request("http://localhost:7070/api/files/stream?path=%2Ftmp%2Fmovie.webm", { headers: { Range: "bytes=0-9" } });
  expect((await gateway.fetch(request)).status).toBe(206);
  expect(forwarded.owner).toBe(identity);
  expect(forwarded.socket).toBe(identity.socket);
  expect(forwarded.request.headers.get("range")).toBe("bytes=0-9");
  expect(new URL(forwarded.request.url).searchParams.get("path")).toBe("/tmp/movie.webm");
  await gateway.fetch(new Request("http://localhost:7070/api/media/stream?path=%2Ftmp%2Fmovie.webm", { headers: { Range: "bytes=0-9" } }));
  expect(new URL(forwarded.request.url).pathname).toBe("/api/files/stream");
  expect(forwarded.request.headers.get("range")).toBe("bytes=0-9");
});

test("unauthenticated media requests never reach a filesystem handler", async () => {
  let proxied = false;
  const gateway = new GatewayServer({
    coreAssets: "/tmp/unused-assets", loginAssets: "/tmp/unused-assets", registry: {},
    sessions: { resolve: async () => { throw Object.assign(new Error("Authentication required"), { status: 401 }); } },
    proxy: async () => { proxied = true; return new Response("unexpected"); },
  });
  const result = await gateway.fetch(new Request("http://localhost:7070/api/files/stream?path=/etc/passwd"));
  expect(result.status).not.toBe(200);
  expect(proxied).toBe(false);
});
