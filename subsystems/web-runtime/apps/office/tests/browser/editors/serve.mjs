// Serves the Office app with the real file service on a throwaway folder. Usage: bun serve.mjs <work folder> <port>
// OFFICE_ROOT serves another copy of the app (for example an older one) in place of the working tree's.
import path from "node:path";

const [work, port] = process.argv.slice(2);
const APPS = path.resolve(import.meta.dirname, "../../../..");
const OFFICE = process.env.OFFICE_ROOT || path.join(APPS, "office");
const { default: FileManagerRpc } = await import(path.join(APPS, "system-ui-server/src/server/rpc/FileManagerRpc.js.transpiled.mjs"));
const rpc = Object.create(FileManagerRpc.prototype);
rpc.getServices = async () => ({ user: { home: work }, fileManager: { findArchiveSegment: async () => null } });
rpc.getUserDirectories = async () => ({ home: work, documents: work });
rpc.watchDirectory = rpc.unwatchDirectory = async () => ({});

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/themes.css"><script type="importmap">{"imports":{"@appmage/app-sdk":"/app-sdk/index.js","@appmage/app-sdk/":"/app-sdk/","zod":"/node_modules/zod/index.js"}}</script>
<style>html,body{margin:0;height:100%}#host{position:absolute;inset:0}</style></head><body><main id="host"></main></body></html>`;
const roots = [["/app-sdk/", path.join(APPS, "../packages/app-sdk/src/client")], ["/app-packages/office/", OFFICE], ["/app-packages/", APPS],
  ["/node_modules/", path.join(APPS, "system-ui-server/node_modules")], ["/", path.join(APPS, "system-ui-server/src/client")]];

Bun.serve({ hostname: "127.0.0.1", port: Number(port), async fetch(request) {
  const url = new URL(request.url), name = decodeURIComponent(url.pathname);
  if (name === "/") return new Response(PAGE, { headers: { "content-type": "text/html" } });
  if (name === "/rpc") {
    const { method, params } = await request.json();
    if (method === "SystemRpc.getMyAccount") return Response.json({ result: { username: "sample", displayName: "Sample Person" } });
    try { return Response.json({ result: await rpc[method.split(".")[1]](params || {}, { identity: { appId: "org.appmage.Office" } }) ?? null }); }
    catch (error) { return Response.json({ error: { message: error.message, code: error.code } }); }
  }
  const file = name === "/api/files/stream" ? url.searchParams.get("path") : roots.filter(([prefix]) => name.startsWith(prefix)).map(([prefix, root]) => path.join(root, prefix === "/app-sdk/" && !path.extname(name) ? `${name.slice(prefix.length)}.js` : name.slice(prefix.length)))[0];   // "@appmage/app-sdk/component" is component.js
  return await Bun.file(file).exists() ? new Response(Bun.file(file)) : new Response("", { status: 404 });
} });
