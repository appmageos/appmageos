#!/usr/bin/env node
// A portal for one test: sign-in and sync, for the trial of two or three test computers (trial.mjs).
// Everything is invented and in memory; no file is written, and no other address is asked. Everybody who signs in is
// the same made-up person. It keeps the rules of the real sync service: one change number per record, tombstones,
// 200 records per write and 500 per read, the key generation. It is also the board where the computers wait for each other.
//
//   node portal.mjs [port]      listens on 127.0.0.1 only; a test VM on the same machine sees it as 10.0.2.2:<port>
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const SCOPE = "account store sync", ACCOUNT = { subscriptionId: "sub-sync-trial", userId: "user-sync-trial", email: "sync-trial@example.invalid", name: "Sync Trial" };
const NAMES = ["127.0.0.1", "localhost", "10.0.2.2"];
const secret = () => randomBytes(24).toString("base64url");
const refusal = (status, code, message = code) => Object.assign(new Error(message), { status, code });

export function trialPortal() {
  const rows = new Map(), codes = new Map(), tokens = new Map(), refreshes = new Map(), blocked = new Set(), board = new Map();
  let clock = 0, generation = 0, rotation = null;
  const grant = (computer) => {
    const access = secret(), refresh = secret();
    tokens.set(access, computer); refreshes.set(refresh, computer);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: SCOPE, account: ACCOUNT, machine: { joined: false, requested: false } };
  };
  const token = (form) => {
    if (form.get("grant_type") === "refresh_token") {
      const computer = refreshes.get(form.get("refresh_token"));
      if (!computer) throw refusal(400, "invalid_grant");
      refreshes.delete(form.get("refresh_token"));
      return grant(computer);
    }
    const computer = codes.get(form.get("device_code"));
    if (!computer) throw refusal(400, "expired_token");
    codes.delete(form.get("device_code"));
    return grant(computer);
  };
  const live = () => [...rows.values()].filter((row) => !row.deleted);
  const sync = {
    info: () => ({ bytes: live().reduce((sum, row) => sum + row.payload.length, 0), quotaBytes: null, lastModified: clock, generation }),
    collections: () => ({ collections: [...new Set(live().map((row) => row.collection))].sort() }),
    read(collection, { since = 0, limit = 500 }) {
      const all = [...rows.values()].filter((row) => row.collection === collection && row.modified > Number(since || 0)).sort((a, b) => a.modified - b.modified);
      const page = all.slice(0, Math.min(500, Math.max(1, Number(limit) || 500)));
      return { records: page.map(({ id, modified, deleted, payload, device }) => ({ id, modified, deleted, payload, device })), cursor: page.at(-1)?.modified ?? Number(since || 0), more: all.length > page.length };
    },
    write(collection, { records, device, generation: from = 0 }) {
      if (!Array.isArray(records) || !records.length || records.length > 200) throw refusal(400, "TOO_MANY");
      if (Number(from) !== generation) throw refusal(409, "STALE_GENERATION");
      const written = records.map((record) => {
        if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(String(record.id)) || (!record.deleted && !/^[A-Za-z0-9+/=_-]+$/u.test(String(record.payload)))) throw refusal(400, "BAD_PAYLOAD");
        clock += 1;
        rows.set(`${collection}/${record.id}`, { collection, id: record.id, deleted: Boolean(record.deleted), payload: record.deleted ? null : record.payload, modified: clock, device: String(device) });
        return { id: record.id, modified: clock };
      });
      return { records: written, cursor: clock };
    },
    rotate({ from, to, rotation: id }) {
      if (generation === to && rotation === id) return { generation };
      if (generation !== from || to !== from + 1) throw refusal(409, "STALE_GENERATION");
      generation = to; rotation = id;
      return { generation };
    },
    wipe() { rows.clear(); return {}; },
  };
  const answer = async (request, url, body) => {
    const { pathname } = url, { method } = request, at = `${method} ${pathname}`;
    if (at === "GET /public/portal/identity") return { ok: true, name: "Sync trial", features: [] };
    if (at === "POST /public/oauth/device_authorization") {
      const device = secret(), user = `TRIAL-${randomBytes(3).toString("hex").toUpperCase()}`;
      codes.set(device, user);
      return { device_code: device, user_code: user, verification_uri: `${url.origin}/device`, expires_in: 600, interval: 5 };
    }
    if (at === "POST /public/oauth/token") return token(new URLSearchParams(body));
    if (at === "POST /public/oauth/revoke") return { ok: true };
    // The board: a computer notes what it did, the others wait for it.
    if (pathname.startsWith("/trial/")) {
      const [, , what, key] = pathname.split("/");
      if (what === "note" && method === "POST") { board.set(key, JSON.parse(body)); return { ok: true }; }
      if (what === "note") return { ok: true, there: board.has(key), note: board.get(key) ?? null };
      if (what === "cut" && method === "POST") { const { computer, cut } = JSON.parse(body); if (cut) blocked.add(computer); else blocked.delete(computer); return { ok: true }; }
      if (what === "records") return { ok: true, records: [...rows.values()].filter((row) => row.collection === key).map(({ id, deleted, device, modified }) => ({ id, deleted, device, modified })) };
      throw refusal(404, "NOT_FOUND");
    }
    if (pathname.startsWith("/public/sync/v1")) {
      const computer = tokens.get(/^Bearer (\S+)$/u.exec(request.headers.authorization || "")?.[1]);
      if (!computer) throw refusal(401, "NOT_SIGNED_IN");
      if (blocked.has(computer)) return null; // no network for this one: the connection ends without an answer
      const rest = pathname.slice("/public/sync/v1".length), collection = /^\/collections\/([a-z][a-z0-9-]{0,31})$/u.exec(rest)?.[1];
      const input = method === "POST" ? JSON.parse(body) : Object.fromEntries(url.searchParams);
      const run = method === "GET" && rest === "/info" ? sync.info() : method === "GET" && rest === "/collections" ? sync.collections()
        : method === "GET" && collection ? sync.read(collection, input) : method === "POST" && collection ? sync.write(collection, input)
          : method === "POST" && rest === "/rotate" ? sync.rotate(input) : method === "DELETE" && !rest ? sync.wipe() : null;
      if (run) return { ok: true, ...run };
    }
    throw refusal(404, "NOT_FOUND");
  };
  return async (request, response) => {
    const send = (status, value) => { response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(value)); };
    try {
      const host = String(request.headers.host || ""), url = new URL(request.url, `http://${host || "none"}`);
      if (!NAMES.includes(url.hostname)) return send(403, { ok: false, code: "OTHER_HOST" });
      let body = "";
      for await (const part of request) { body += part; if (body.length > 16 * 1024 * 1024) return request.destroy(); }
      const value = await answer(request, url, body);
      if (value === null) return request.socket.destroy();
      send(200, value);
    } catch (error) {
      send(error.status || 500, { ok: false, code: error.code || "ERROR", error: error.code || "ERROR", message: error.status ? error.message : "The request failed." });
    }
  };
}

export async function startPortal(port = 0) {
  const server = createServer(trialPortal());
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await startPortal(Number(process.argv[2]) || 4998);
  process.stdout.write(`Ready: ${url}. Everything is in memory and gone when this ends.\n`);
}
