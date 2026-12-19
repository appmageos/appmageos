import { BaseClass, Logger } from "../runtime-kit/index.js";
import { runPasswordHelper } from "../runtime-kit/password-helper.js";
import { AssetServer, NO_STORE } from "./AssetServer.js";
import { GatewayError, forbidden, gatewayErrorResponse, notFound } from "./GatewayErrors.js";
import { proxyUnix } from "./Proxy.js";
import { WebSocketRelay } from "./WebSocketRelay.js";
import { UserDataHomes } from "./UserDataHomes.js";
import { openOwnedFile, ownedFileBody } from "./OwnedFiles.js";
import { GreeterSecret, loopbackPeerUid, originAllowed, STATE_CHANGING_METHODS } from "./CallerIdentity.js";
import {
  APP_TOKEN_COOKIE, InstalledApps, appOrigin, appSecurityHeaders, bootPage, bootScript, classifyHost,
  experienceSecurityHeaders, isReservedAppId, sameOriginOnly, withHeaders,
} from "./AppOrigins.js";
import path, { dirname } from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { createSdkAssetResolver } from "../../../../packages/app-sdk/src/server/public-entries.js";

// spawnSync here used to block this ENTIRE gateway process -- the single
// Node event loop that also proxies every already-connected desktop/panel/
// dialog_overlay socket -- for the full subprocess duration on every login
// and every no-token /runtime websocket upgrade (SessionRouter.js below has
// the hotter, per-surface-connection instance of the same bug). Confirmed
// live 2026-09-02 as the dominant cause of the panel surface's ~2s stall
// right after first-paint: its own /runtime upgrade request landed while
// another surface's getent/python spawnSync was still running, so nothing
// on the gateway -- proxied traffic included -- could move until it exited.
const execFileAsync = promisify(execFile);

const APP_ROUTE = /^\/apps\/([a-z0-9][a-z0-9._-]{0,127})(\/.*)?$/;
const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
// App-scoped tokens are short-lived; the app renews its HttpOnly cookie at /api/session/refresh
// on its own host while the person's login is live (app-spec §11.2 security 1).
const APP_TOKEN_TTL_MS = 15 * 60 * 1000;
// How long the gateway reuses an app's file root before asking the session again. Shorter than
// the session's lease grace (AppRootLeases, 30 s), so a cached root is always still mounted.
const APP_ROOT_TTL_MS = 20 * 1000;
// What an app host serves from the installed package: its client code and its assets, never its
// backend, tests or docs.
const APP_PUBLIC_PREFIXES = ["/src/client/", "/assets/"];

function appCookie(token, ttlMs) {
  return `${APP_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}; HttpOnly; SameSite=Strict`;
}

function sessionTtlMs() {
  const configured = Number(process.env.APPMAGE_SESSION_TOKEN_TTL_MS);
  return Number.isFinite(configured) && configured >= 1_000 ? configured : DEFAULT_SESSION_TTL_MS;
}

function sessionCookie(token, ttlMs) {
  return `appmage_session=${encodeURIComponent(token)}; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}; SameSite=Lax`;
}

/**
 * A request made by a page on the Experience origin: Fetch Metadata says same-origin, or the
 * Referer is on that origin (the Experience page keeps a same-origin referrer policy).
 */
function fromExperiencePage(request, origin) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const referer = request.headers.get("referer") || "";
  return referer.toLowerCase().startsWith(`${origin}/`);
}

export class GatewayServer extends BaseClass {
  constructor({ coreAssets, loginAssets, registry, sessions, applicationPackages = [], appsRoot, proxy = proxyUnix, relay = new WebSocketRelay(), greeterSecret = new GreeterSecret(), peerUid = loopbackPeerUid, installedApps = new InstalledApps(), userDataHomes = new UserDataHomes() }, appServer = null) {
    super(appServer);
    this.installedApps = installedApps;
    this.appRoots = new Map(); // "<uid>:<id>" -> { version, root, at } | { version, pending }
    this.port = Number(process.env.APPMAGE_GATEWAY_PORT) || 7070;
    this.greeterSecret = greeterSecret;
    this.peerUid = peerUid;
    this.coreAssets = coreAssets instanceof AssetServer ? coreAssets : new AssetServer({ root: coreAssets });
    this.registry = registry;
    this.sessions = sessions;
    this.proxy = proxy;
    this.relay = relay;
    // Like core client source, immutable built-in client modules must load
    // before the app has authenticated its runtime transport. Never expose a
    // package root, private backend, tests or docs through this public route.
    const applicationRoot = appsRoot || path.resolve(this.coreAssets.root, "../../..");
    this.packageAssets = new Map(applicationPackages.map(item => [item.package, {
      client: new AssetServer({ root: path.join(applicationRoot, item.package, "src/client") }),
      assets: new AssetServer({ root: path.join(applicationRoot, item.package, "assets") })
    }]));
    this.sdkRoot = path.resolve(applicationRoot, "../packages/app-sdk");
    this.sdkAssets = new AssetServer({ root: this.sdkRoot });
    this.resolveSdkAsset = createSdkAssetResolver(this.sdkRoot);

    // Resolve node_modules root relative to coreAssets root (apps/core/src/client -> apps/core)
    const appRoot = dirname(dirname(this.coreAssets.root));
    this.nodeModulesAssets = new AssetServer({ root: appRoot });

    // Experience Runtime host assets (blank-window bug hunt, 2026-09-15):
    // the runtime host + default project template were served via a raw
    // file:// URL (webview.load_uri("file:///usr/share/appmage/
    // experience-host/assets/experience-runtime.html")) -- confirmed live
    // that WebGL/Babylon content loaded that way never visually composites
    // on this hardware (native window correctly mapped/visible, a real
    // WebGL2 context is created, zero errors, yet nothing renders), while
    // the SAME WebGL content served via this gateway's http://localhost
    // origin (e.g. the avatar overlay, three.js, known-working in
    // production) renders fine. Serving the runtime host the same way
    // every other first-party WebGL surface already is is the fix, not a
    // hosting-architecture change -- same AssetServer pattern as
    // coreAssets/nodeModulesAssets above, just a second root.
    this.experienceHostAssets = new AssetServer({ root: "/usr/share/appmage/experience-host/assets" });

    // Editable Experience projects (Phase 5, "agent end-to-end" validation
    // pass, 2026-09-15): the gap the comment above used to flag as
    // "a separate concern not addressed by this route" -- a project cloned
    // by ExperienceRuntimeService.ensureDefaultProject lives on disk at an
    // absolute path OUTSIDE experienceHostAssets' root, and its entrypoint
    // scripts never loaded (confirmed live: `createSession` against a real
    // cloned project's absolute path put the session in status ERROR,
    // "Failed to load .../src/entrypoints/<id>.js" -- a plain root-relative
    // <script src> can only ever resolve against THIS gateway's own origin,
    // never an arbitrary filesystem path).
    //
    // Second bug found live testing this fix: this gateway process itself
    // runs as root (unlike ExperienceRuntimeService, which runs inside the
    // per-uid session/main.js process AS that uid) -- computing this root
    // from process.env.HOME/XDG_DATA_HOME here (matching
    // ExperienceRuntimeService's editableProjectsRoot(), the first thing
    // tried) resolves against ROOT's own home, not the actual desktop
    // user's, silently pointing at a directory that doesn't exist and
    // making every request 404 out of AssetServer.resolve() -- which then
    // fell through to this file's final proxy-to-session-socket fallback
    // and surfaced as a confusing unrelated 502 UPSTREAM_UNAVAILABLE, not
    // a 404. The root is therefore keyed off the resolved request identity's
    // uid (see the multi-user note below), not the process environment.
    // (The chat media/blobs routes further down still hardcode uid 1000;
    // tracked as a separate task.)
    //
    // AssetServer's existing realpath+isInside canonicalization is what
    // actually enforces "only inside this root, no traversal" -- serving
    // an arbitrary CLIENT-SUPPLIED absolute path directly (instead of a
    // fixed root + relative suffix, as done here and in
    // ExperienceRuntimeService's matching `projectUrlBase` computation)
    // would defeat that guarantee, which is why this stays a second fixed
    // AssetServer root instead of a generic passthrough.
    //
    // Multi-user fix (2026-10-03): the uid-1000-only assumption above broke
    // every other user (confirmed live: a VM booted from the installer image
    // runs its live desktop as uid 953, so every /experience-project/ request
    // 404'd and the session went to ERROR). The root is now resolved per
    // request from the session identity (same `sessions.resolve()` the
    // proxy routes use), with a cached AssetServer per uid. There is NO
    // fallback user: an unresolvable identity is refused (fail closed). The
    // uid is coerced to a plain integer before it is ever interpolated into
    // a path.
    this.experienceProjectsAssetsByUid = new Map();
    this.userDataHomes = userDataHomes;

    // OS Asset Engine local content-addressed cache (2026-09-16, "make
    // Experience practical" pass -- real bug found live): a resolved
    // asset's `localPath` (e.g. from ctx.assets.require()'s onReady) is a
    // real filesystem path under here, and the natural thing to do with it
    // -- `fetch("file://" + localPath)`, which the pre-existing
    // library/prefabs#Vehicle swap logic already assumed worked -- is
    // actually BLOCKED by WebKit for a page served over http(s), confirmed
    // live via a plain fetch() test (not just Babylon's internal loader):
    // "Error status: 0". Every downloaded asset was therefore silently
    // unloadable as a real model in this runtime until now. Same fixed-
    // root-plus-AssetServer pattern as experienceHostAssets/
    // experienceProjectsAssets above -- never a generic passthrough of a
    // client-supplied path, for the same traversal-safety reason those
    // two document. Root matches AssetEngineService.js's own OBJECTS_ROOT
    // constant exactly (CACHE_ROOT/objects/sha256) -- keep both in sync by
    // hand if either changes; there is no single shared source for this
    // one path today.
    this.experienceAssetCache = new AssetServer({
      root: "/var/lib/appmage/assets/objects/sha256",
    });
  }

  /**
   * The AssetServer for the requesting user's own Experience projects tree (see the constructor
   * comment). Fails CLOSED: an unresolvable identity or a non-integer uid is refused outright --
   * there is deliberately no default user, since falling back to another account's tree would
   * serve one user's files to a different (or unauthenticated) requester.
   */
  /** The caller's uid: its session identity, else the loopback peer (same rule as Experience projects). */
  async callerUid(request, nativeServer) {
    let raw = null;
    try { raw = (await this.resolveIdentity(request))?.uid; } catch { raw = null; }
    if (raw == null) {
      try { raw = await this.peerUid(nativeServer?.requestIP?.(request), this.port); } catch { raw = null; }
    }
    const uid = (typeof raw === "number" || typeof raw === "string") && /^\d{1,10}$/.test(String(raw)) ? Number(raw) : NaN;
    return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
  }

  /**
   * A chat media file or blob of the caller (opened, owned by the caller, never through a link;
   * OwnedFiles.js), or null. Names are single path segments. Nothing is served while the caller's
   * home is not open (UserDataHomes).
   */
  async chatFileFor(request, nativeServer, kind, name) {
    if (!name || name.includes("/") || name.includes("\0") || name === "." || name === "..") return null;
    const uid = await this.callerUid(request, nativeServer);
    if (uid === null) return null;
    const dataHome = await this.userDataHomes.dataHome(uid).catch(() => null);
    if (!dataHome) return null;
    return openOwnedFile(path.join(dataHome, "appmage", "chat", kind), name, uid);
  }

  async experienceProjectsServerFor(request) {
    const identity = await this.resolveIdentity(request);
    // Strict: only a non-negative integer or its plain decimal string. Number() alone would map
    // null, "", false and [] to 0 (root) and accept "1e3"/"0x10"-style spellings.
    const raw = identity?.uid;
    const uid = (typeof raw === "number" || typeof raw === "string") && /^\d{1,10}$/.test(String(raw)) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(uid)) throw forbidden("Session identity is required for Experience project assets");
    return this.experienceProjectsServerForUid(uid);
  }

  /** One asset server per uid and data home; the data home comes from the resolver (it moves into the home at the first 0.3 login). */
  async experienceProjectsServerForUid(uid) {
    const dataHome = await this.userDataHomes.dataHome(uid);
    const root = path.join(dataHome, "appmage", "experience", "projects");
    let server = this.experienceProjectsAssetsByUid.get(uid);
    if (!server || server.root !== root) {
      server = new AssetServer({ root, cacheControl: NO_STORE, ownerUid: uid });
      this.experienceProjectsAssetsByUid.set(uid, server);
    }
    return server;
  }

  async handle(request, nativeServer) {
    if ((request.headers.get("upgrade") || "").toLowerCase() === "websocket") {
      try {
        if (new URL(request.url).pathname !== "/runtime") throw notFound("WebSocket route is not registered");
        const scope = classifyHost(request, this.port);
        if (scope.kind === "invalid" || scope.kind === "experience") throw notFound("WebSocket route is not registered");
        // An app host takes only its own exact Origin: apps share the site app.localhost, so
        // SameSite alone would let one app's page open another app's transport (audit F1).
        if (scope.kind === "app" ? request.headers.get("origin") !== scope.origin : !originAllowed(request, this.port)) {
          throw forbidden("Cross-origin connection refused");
        }
        const identity = scope.kind === "app" ? await this.appIdentity(request, scope) : await this.resolveIdentity(request);
        if (!nativeServer?.upgrade(request, { data: { identity } })) {
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
        return undefined;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 403) this.log.warn("Refused WebSocket upgrade", { reason: error.message, origin: request.headers.get("origin") || undefined });
        else if (!(error instanceof GatewayError && error.status === 401)) this.log.error("WebSocket upgrade error:", error);
        return gatewayErrorResponse(error);
      }
    }
    return this.fetch(request, nativeServer);
  }

  /**
   * sessions.resolve() plus a rate-limited record of every refusal, so a
   * first-party caller that lost its token shows up in the journal by path
   * instead of failing silently.
   */
  async resolveIdentity(request, scope) {
    try {
      return scope ? await this.sessions.resolve(request, scope) : await this.sessions.resolve(request);
    } catch (error) {
      if (error instanceof GatewayError && error.status === 401) this.noteRefusal(request, error);
      throw error;
    }
  }

  noteRefusal(request, error) {
    const url = new URL(request.url);
    const key = `${request.method} ${url.pathname.split("/").slice(0, 3).join("/")}`;
    const now = Date.now();
    this.refusals ||= new Map();
    const last = this.refusals.get(key) || 0;
    if (now - last < 60_000) return;
    if (this.refusals.size > 256) this.refusals.clear();
    this.refusals.set(key, now);
    this.log.warn("Refused unauthenticated request", {
      route: key,
      reason: error.message,
      origin: request.headers.get("origin") || undefined,
      referer: (request.headers.get("referer") || "").split("?")[0] || undefined,
    });
  }

  async handleAuthenticate(body, request) {
    const params = body.params || {};
    const username = params.username;
    const password = params.password;
    try {
      // Password on stdin, never argv (readable by every local user through /proc). The
      // helper's output is never logged: it can name the account or echo input.
      const { code: status } = await runPasswordHelper(username, password);
      if (status !== 0) this.log.warn(`Authentication script failed with code ${Number(status) || 0}`);
      return Response.json({
        v: 1,
        type: "result",
        id: body.id,
        result: { success: status === 0 }
      });
    } catch (err) {
      this.log.error("Authentication execution failed in gateway:", err);
      return Response.json({
        v: 1,
        type: "result",
        id: body.id,
        result: { success: false }
      });
    }
  }

  async fetch(request, nativeServer) {
    try {
      const url = new URL(request.url);

      if (url.pathname === "/api/health") {
        return Response.json({ status: "ok", ready: true, appId: "com.appmage.core" });
      }
      if (url.pathname === "/healthz") {
        return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
      }
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method)) {
        return new Response("Method Not Allowed", { status: 405 });
      }
      // Installed apps and Experiences have origins of their own; nothing of the system origin is
      // reachable from them (audit F1/F2).
      const scope = classifyHost(request, this.port);
      if (scope.kind === "invalid") return gatewayErrorResponse(notFound());
      if (scope.kind === "app") return await this.#appHost(request, url, scope);
      if (scope.kind === "experience") return await this.#experienceHost(request, url, nativeServer);
      // A website (or a sandboxed frame, Origin "null") can send a simple
      // POST to localhost without a preflight. Its side effects would run even
      // though it cannot read the reply, so any foreign Origin is refused
      // before routing (audit U1).
      if (STATE_CHANGING_METHODS.has(request.method) && !originAllowed(request, this.port)) {
        return gatewayErrorResponse(forbidden("Cross-origin request refused"));
      }

      if (url.pathname === "/api/session/refresh" && request.method === "POST") {
        const ttlMs = sessionTtlMs();
        const { identity, token } = await this.sessions.refreshCapability(request, Date.now() + ttlMs);
        return Response.json({
          success: true,
          sessionToken: token,
          expiresIn: Math.floor(ttlMs / 1000),
          uid: identity.uid,
        }, {
          headers: {
            "cache-control": "no-store",
            "set-cookie": sessionCookie(token, ttlMs),
          },
        });
      }

      if (url.pathname === "/api/session/app-token" && request.method === "POST") {
        return await this.#issueAppToken(request);
      }

      // 1. Intercept special Auth RPC methods in the gateway
      if (url.pathname === "/rpc" && request.method === "POST") {
        try {
          const body = await request.clone().json();
          if (body?.method === "AuthRpc.issueGreetdSessionToken") {
            return await this.handleIssueGreetdSessionToken(body, request, nativeServer);
          }
          if (body?.method === "AuthRpc.authenticate") {
            return await this.handleAuthenticate(body, request);
          }
        } catch (e) {
          // ignore and let it route to user runtime socket
        }
      }

      // Public installed code only; runtime RPC/data remain authenticated.
      if (url.pathname.startsWith("/app-packages/") || url.pathname.startsWith("/app-sdk/")) {
        if (!["GET", "HEAD"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
        if (url.pathname.startsWith("/app-sdk/")) {
          const file = await this.resolveSdkAsset(url.pathname);
          return file && await this.sdkAssets.serve(`/${path.relative(this.sdkRoot, file).split(path.sep).join("/")}`, request) || gatewayErrorResponse(notFound());
        }
        const match = /^\/app-packages\/([a-zA-Z0-9_-]+)\/(src\/client|assets)\/(.+)$/u.exec(url.pathname);
        const assetRoots = match && this.packageAssets.get(match[1]);
        if (!assetRoots) return gatewayErrorResponse(notFound());
        return await assetRoots[match[2] === "assets" ? "assets" : "client"].serve(`/${match[3]}`, request) || gatewayErrorResponse(notFound());
      }

      // 2. Serve SPA page routes generically (GET requests with no file extension and no API/special prefixes)
      const isPage = request.method === "GET" &&
                     !url.pathname.includes(".") &&
                     !url.pathname.startsWith("/api/") &&
                     !url.pathname.startsWith("/rpc") &&
                     !url.pathname.startsWith("/node_modules/") &&
                     !url.pathname.startsWith("/apps/") &&
                     !url.pathname.startsWith("/assets/") &&
                     // Bug found live (2026-09-16): a content-addressed cache
                     // path (/experience-asset-cache/<sha256-hash>) has no
                     // "." in it at all, so it was silently swallowed by the
                     // generic SPA-page fallback below and served index.html
                     // instead of the real asset -- confirmed live via a real
                     // fetch returning HTML where a GLB was expected.
                     !url.pathname.startsWith("/experience-asset-cache/") &&
                     url.pathname !== "/healthz";
      if (isPage) {
        const res = await this.coreAssets.serve("/index.html", request);
        if (res) return res;
      }

      // 3. Serve logo.png / public/logo.png from /usr/share/appmage/logo.png
      if (url.pathname === "/logo.png" || url.pathname === "/public/logo.png") {
        const file = Bun.file("/usr/share/appmage/logo.png");
        if (await file.exists()) {
          return new Response(request.method === "HEAD" ? null : file, {
            headers: { "Content-Type": "image/png" }
          });
        }
      }

      // 4. Serve node_modules
      if (url.pathname.startsWith("/node_modules/")) {
        const res = await this.nodeModulesAssets.serve(url.pathname, request);
        if (res) return res;
      }

      // 4.1 Serve the Experience Runtime host tree (runtime host, SDK,
      // shared library, and the built-in default-project template -- all
      // of which live under this same root already; a user's own EDITABLE
      // cloned project, elsewhere on disk, is a separate concern not
      // addressed by this route).
      if (url.pathname.startsWith("/experience-host/")) {
        const res = await this.experienceHostAssets.serve(url.pathname.slice("/experience-host".length), request);
        if (res) return res;
      }

      // 4.2 Serve a user's own EDITABLE Experience project tree (see the
      // experienceProjectsAssets comment in the constructor above).
      if (url.pathname.startsWith("/experience-project/")) {
        const res = await (await this.experienceProjectsServerFor(request)).serve(url.pathname.slice("/experience-project".length), request);
        if (res) return res;
      }

      // 4.3 Serve the OS Asset Engine's local content-addressed cache (see
      // the experienceAssetCache comment in the constructor above) --
      // gives sdk/asset-set.js's loadModel() a same-origin http(s) URL for
      // a resolved asset's localPath instead of an unloadable file:// one.
      if (url.pathname.startsWith("/experience-asset-cache/")) {
        const res = await this.experienceAssetCache.serve(url.pathname.slice("/experience-asset-cache".length), request);
        if (res) return res;
      }

      // 4.5 Serve chat media files and blobs from the caller's own data home (the resolver's;
      // inside the person's home since 0.3 -- user-home-persistence.md section 1b).
      if (url.pathname.startsWith("/api/chat/media/") || url.pathname.startsWith("/api/blobs/")) {
        const media = url.pathname.startsWith("/api/chat/media/");
        const name = decodeURIComponent(url.pathname.slice(media ? "/api/chat/media/".length : "/api/blobs/".length));
        const file = await this.chatFileFor(request, nativeServer, media ? "media" : "blobs", name);
        if (file) {
          const headers = { "Content-Type": media ? "image/jpeg" : "application/octet-stream", "Cache-Control": "private, max-age=86400",
            "Content-Length": String(file.info.size) };
          if (request.method === "HEAD") {
            await file.handle.close().catch(() => {});
            return new Response(null, { headers });
          }
          return new Response(ownedFileBody(file), { headers });
        }
        return gatewayErrorResponse(notFound());
      }



      // User files belong to the authenticated session, not the root gateway.
      // The gateway has PrivateTmp and cannot see the session's /tmp files;
      // the session handler also supplies MIME and HTTP Range responses.
      if (url.pathname === "/api/files/stream" || url.pathname === "/api/media/stream") {
        const identity = await this.resolveIdentity(request);
        if (url.pathname === "/api/media/stream") {
          const streamUrl = new URL(request.url);
          streamUrl.pathname = "/api/files/stream";
          return await this.proxy(new Request(streamUrl, request), identity.socket, identity);
        }
        return await this.proxy(request, identity.socket, identity);
      }

      // 5. Serve local core client assets (assets, core, components, appearance, layouts, etc.)
      const res = await this.coreAssets.serve(url.pathname, request);
      if (res) return res;

      // 6. App route handler
      const appMatch = APP_ROUTE.exec(url.pathname);
      if (appMatch) return await this.#app(request, appMatch[1], appMatch[2] || "/");

      // 7. Proxy everything else to user session socket (unhandled assets, dynamic API, /rpc, /readyz)
      const identity = await this.resolveIdentity(request);
      return await this.proxy(request, identity.socket, identity);
    } catch (error) {
      return gatewayErrorResponse(error);
    }
  }

  /**
   * Mints a session token. Who may ask is decided by the kernel-reported UID
   * of the calling socket, never by the request body (audit U2):
   *
   * - root (session supervisors, os-cfg as root): any human account; reuses
   *   that account's live session so a desktop already running keeps its token.
   * - the account itself (os-cfg in a terminal, appmage-start-session when the
   *   greeter did not pass a token): its own token, same reuse rule.
   * - the greeter account, after PAM: any human account, and only with the
   *   per-boot greeter secret. This is a new login, so it starts a new session.
   *
   * Browsers never mint: a request carrying an Origin is refused, and so is
   * every other caller. No secret configured means greeter minting is refused.
   */
  async handleIssueGreetdSessionToken(body, request, nativeServer) {
    const params = body.params || {};
    const username = params.username;
    const refuse = (message, status = 403, code = "FORBIDDEN") => Response.json({
      v: 1, type: "error", id: body.id, error: { code, message },
    }, { status });

    if (request.headers.get("origin") !== null) return refuse("Session tokens are not issued to web pages.");
    if (typeof username !== "string" || !/^[a-z_][a-z0-9_.-]{0,31}\$?$/i.test(username)) {
      return refuse("A valid username is required.", 400, "BAD_REQUEST");
    }

    let callerUid = null;
    try {
      callerUid = await this.peerUid(nativeServer?.requestIP?.(request), this.port);
    } catch {
      callerUid = null;
    }
    if (callerUid === null) return refuse("The caller could not be identified.");

    let userEntry;
    try {
      const result = await execFileAsync("getent", ["passwd", username], { encoding: "utf8" });
      if (!result.stdout) throw new Error("User not found");
      const parts = result.stdout.trim().split(":");
      userEntry = { username: parts[0], uid: Number(parts[2]), gid: Number(parts[3]), home: parts[5], shell: parts[6] };
    } catch {
      userEntry = null;
    }

    const greeterUid = await this.sessions.greeterIdentity?.().then(identity => Number(identity.uid)).catch(() => null);
    const isRoot = callerUid === 0;
    const isGreeter = greeterUid !== null && callerUid === greeterUid;
    const isSelf = userEntry !== null && callerUid === userEntry.uid;
    if (!isRoot && !isGreeter && !isSelf) {
      this.log.warn("Refused session-token request", { callerUid, username });
      return refuse("Unauthorized greeter token request.", 401, "UNAUTHORIZED");
    }
    if (isGreeter && !isSelf && !(await this.greeterSecret.matches(params.greeterSecret))) {
      this.log.warn("Refused greeter session-token request without the greeter secret", { callerUid });
      return refuse("Unauthorized greeter token request.", 401, "UNAUTHORIZED");
    }
    if (!userEntry) {
      return refuse(`Unix user not found: ${username}`, 400, "USER_NOT_FOUND");
    }
    if (!(userEntry.uid > 0) || userEntry.uid === greeterUid || /(nologin|false)$/.test(userEntry.shell || "")) {
      return refuse("Session tokens are issued only for people's accounts.");
    }

    if (!this.sessions.verifier) {
      return Response.json({
        v: 1,
        type: "error",
        id: body.id,
        error: { code: "CONFIG_ERROR", message: "Session verifier is not initialized in gateway." }
      }, { status: 500 });
    }

    const expiresAt = Date.now() + sessionTtlMs();
    const existing = isGreeter ? null : await this.sessions.activeSessionId?.(userEntry.uid);
    const sessionId = existing || randomUUID();
    if (!existing) await this.sessions.activateCapability({ uid: userEntry.uid, sessionId });
    const token = this.sessions.verifier.issue({
      uid: userEntry.uid,
      user: userEntry.username,
      userId: `unix:${userEntry.uid}`,
      appId: "user-session-server",
      sessionId,
      expiresAt
    });

    return Response.json({
      v: 1,
      type: "result",
      id: body.id,
      result: {
        success: true,
        sessionToken: token,
        user: {
          userId: `unix:${userEntry.uid}`,
          username: userEntry.username,
          uid: userEntry.uid,
          gid: userEntry.gid,
          home: userEntry.home,
          roles: ["os:user"]
        }
      }
    });
  }


  /** The identity on an app host, with the trust of the app as installed now. */
  async appIdentity(request, scope) {
    const identity = await this.resolveIdentity(request, scope);
    const app = await this.installedApps.byLabel(identity.uid, scope.label);
    // Uninstalled (or replaced by another id) since the token was minted: refused.
    if (!app || app.id !== identity.appId || app.kind === "web") throw forbidden("App is not installed");
    return { ...identity, trust: app.trust, app };
  }

  /**
   * Where an installed app's window files are. A package install keeps them inside its signed
   * image, which only the session can mount (AppPackages.installedAppRoot through Root1), so the
   * gateway asks the session (CreationRpc.openAppRoot, as the system), which holds the mount while
   * the app has a window. Cached per uid, app and version: an update or rollback asks again.
   */
  async appFileRoot(app, caller) {
    const key = `${caller.uid}:${app.id}`;
    const cached = this.appRoots.get(key);
    if (cached?.version === app.version) {
      if (cached.pending) return cached.pending;
      if (Date.now() - cached.at < APP_ROOT_TTL_MS) return cached.root;
    }
    const pending = this.#openAppRoot(app, caller).then((root) => {
      this.appRoots.set(key, { version: app.version, root, at: Date.now() });
      return root;
    }, (error) => {
      if (this.appRoots.get(key)?.pending === pending) this.appRoots.delete(key);
      throw error;
    });
    this.appRoots.set(key, { version: app.version, pending });
    return pending;
  }

  async #openAppRoot(app, caller) {
    const system = { uid: caller.uid, user: caller.user, userId: caller.userId, appId: "user-session-server" };
    const call = new Request("http://appmage.local/rpc", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ v: 1, type: "request", id: randomUUID(), method: "CreationRpc.openAppRoot", params: { appId: app.id } }),
    });
    const frame = await (await this.proxy(call, caller.socket, system)).json().catch(() => null);
    const result = frame?.type === "result" ? frame.result : null;
    if (result?.ok && typeof result.root === "string" && path.isAbsolute(result.root)) return result.root;
    const code = result?.code || frame?.error?.code || "APP_FILES_UNAVAILABLE";
    if (code === "APP_DISABLED") throw forbidden(result?.error || "This app is turned off");
    if (code === "NOT_FOUND") throw notFound("App is not installed");
    if (code === "APP_DAMAGED") throw new GatewayError(409, code, "The app's files are damaged; install it again");
    throw new GatewayError(502, code, "The app's files are not available");
  }

  /**
   * A short-lived token for one installed app, asked for by a system surface (the desktop, when it
   * opens the app's window). The shell puts it in an HttpOnly cookie on the app's own host, so the
   * app's script never sees it. App tokens never mint further tokens.
   */
  async #issueAppToken(request) {
    const identity = await this.resolveIdentity(request);
    if (identity.user === "greeter" || identity.aud !== undefined) throw forbidden("App sessions are issued to the desktop only");
    let body = {};
    try { body = await request.json(); } catch {}
    const appId = typeof body?.appId === "string" ? body.appId : "";
    if (!appId || isReservedAppId(appId)) throw forbidden("Not an installed app");
    const app = await this.installedApps.byId(identity.uid, appId);
    if (!app || app.kind === "web") throw notFound("App is not installed");
    const token = this.sessions.issueAppToken(identity, app, Date.now() + APP_TOKEN_TTL_MS);
    const origin = appOrigin(app.id, this.port);
    return Response.json({
      success: true, appId: app.id, name: app.name, trust: app.trust, grants: app.grants,
      origin, url: `${origin}/`, token, expiresIn: Math.floor(APP_TOKEN_TTL_MS / 1000),
    }, { headers: { "cache-control": "no-store" } });
  }

  /** Everything an installed app's own host serves (app-spec §11.2 security 1 and 3). */
  async #appHost(request, url, scope) {
    let grants = [];
    const secure = response => withHeaders(response, appSecurityHeaders(scope.origin, grants));
    try {
      if (STATE_CHANGING_METHODS.has(request.method) && !sameOriginOnly(request, scope.origin)) {
        throw forbidden("Cross-origin request refused");
      }
      if (url.pathname === "/api/session/refresh" && request.method === "POST") {
        const { token } = await this.sessions.refreshCapability(request, Date.now() + APP_TOKEN_TTL_MS, scope);
        return secure(Response.json({ success: true, expiresIn: Math.floor(APP_TOKEN_TTL_MS / 1000) }, {
          headers: { "cache-control": "no-store", "set-cookie": appCookie(token, APP_TOKEN_TTL_MS) },
        }));
      }
      const identity = await this.appIdentity(request, scope);
      const { app, ...caller } = identity;
      grants = app.grants;
      if (url.pathname === "/rpc" && request.method === "POST") {
        return secure(await this.proxy(request, caller.socket, caller));
      }
      if (request.method !== "GET" && request.method !== "HEAD") throw notFound();
      if (url.pathname.startsWith("/app-sdk/")) {
        const file = await this.resolveSdkAsset(url.pathname);
        const res = file && await this.sdkAssets.serve(`/${path.relative(this.sdkRoot, file).split(path.sep).join("/")}`, request);
        return secure(res || gatewayErrorResponse(notFound()));
      }
      if (url.pathname === "/__appmage/boot.js") {
        return secure(new Response(bootScript(app), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } }));
      }
      const files = new AssetServer({ root: await this.appFileRoot(app, caller), index: "src/client/index.html" });
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const page = await files.serve("/src/client/index.html", request);
        return secure(page || new Response(bootPage(app), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } }));
      }
      if (APP_PUBLIC_PREFIXES.some(prefix => url.pathname.startsWith(prefix))) {
        return secure(await files.serve(url.pathname, request) || gatewayErrorResponse(notFound()));
      }
      return secure(gatewayErrorResponse(notFound()));
    } catch (error) {
      return secure(gatewayErrorResponse(error));
    }
  }

  /**
   * The Experience origin: its runtime, the shared asset cache and libraries, and the person's
   * own projects, read-only. No token reaches it; the person's projects are found by the kernel
   * uid of the caller and are only given to the Experience page itself (audit F2).
   */
  async #experienceHost(request, url, nativeServer) {
    const secure = response => withHeaders(response, experienceSecurityHeaders());
    try {
      if (request.method !== "GET" && request.method !== "HEAD") throw forbidden("The Experience origin is read-only");
      if (url.pathname.startsWith("/experience-host/")) {
        return secure(await this.experienceHostAssets.serve(url.pathname.slice("/experience-host".length), request) || gatewayErrorResponse(notFound()));
      }
      if (url.pathname.startsWith("/experience-asset-cache/")) {
        return secure(await this.experienceAssetCache.serve(url.pathname.slice("/experience-asset-cache".length), request) || gatewayErrorResponse(notFound()));
      }
      if (url.pathname.startsWith("/node_modules/")) {
        return secure(await this.nodeModulesAssets.serve(url.pathname, request) || gatewayErrorResponse(notFound()));
      }
      if (url.pathname.startsWith("/experience-project/")) {
        // Only for the Experience page itself: a website the person visits runs under the same
        // uid, so a request from any other page (or one hiding where it came from) is refused.
        if (!fromExperiencePage(request, `http://${new URL(request.url).host}`.toLowerCase())) throw forbidden("Experience projects are only served to the Experience page");
        let uid = null;
        try { uid = await this.peerUid(nativeServer?.requestIP?.(request), this.port); } catch { uid = null; }
        if (!Number.isSafeInteger(uid) || uid <= 0) throw forbidden("The caller could not be identified");
        const server = await this.experienceProjectsServerForUid(uid);
        return secure(await server.serve(url.pathname.slice("/experience-project".length), request) || gatewayErrorResponse(notFound()));
      }
      return secure(gatewayErrorResponse(notFound()));
    } catch (error) {
      return secure(gatewayErrorResponse(error));
    }
  }

  async #app(request, appId, suffix) {
    const app = this.registry.get(appId);
    if (!app) throw notFound("Application is not registered");
    const identity = app.public ? { uid: "public", appId } : await this.resolveIdentity(request);
    if (!app.public && identity.appId !== appId) throw forbidden("Session is not authorized for this application");
    if (app.mode === "static") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      const assets = new AssetServer({ root: app.root });
      return await assets.serve(suffix, request) || gatewayErrorResponse(notFound());
    }
    return this.proxy(request, app.socket, identity, suffix);
  }

  listen(options = {}) {
    const server = Bun.serve({
      hostname: options.hostname || "127.0.0.1",
      port: options.port === undefined ? 7070 : options.port,
      fetch: (request, server) => this.handle(request, server),
      websocket: {
        // 30-second server-side ping keeps the TCP connection alive through
        // NAT timeouts, QEMU virtual NICs, and background-tab throttling.
        // The NativeTransport client responds to 'ping' frames with 'pong';
        // if no pong arrives within idleTimeout the server closes the socket.
        idleTimeout: 120, // seconds — close if no traffic at all for 2 minutes
        open: ws => { void this.relay.open(ws); },
        message: (ws, message) => this.relay.message(ws, message),
        drain: ws => this.relay.drain(ws),
        close: (ws, code, reason) => {
          // Log every WS close with code+reason so we can diagnose disconnect causes.
          const uid = ws.data?.identity?.uid ?? "unknown";
          if (code !== 1000 && code !== 1001) {
            this.log.info(`WS uid=${uid} closed code=${code} reason=${reason || "(none)"}`);
          }
          this.relay.close(ws);
        },
      },
    });
    this.port = server.port;
    return server;
  }
}
