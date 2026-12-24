import { BaseClass, Logger } from "../runtime-kit/index.js";
import { AssetServer, SharedAssetServer } from "./AssetServer.js";
import { GatewayError, forbidden, gatewayErrorResponse, notFound } from "./GatewayErrors.js";
import { proxyUnix } from "./Proxy.js";
import { WebSocketRelay } from "./WebSocketRelay.js";
import { AccountFiles, SessionInstalledApps } from "./AccountFiles.js";
import { makeInert } from "../shared/inert-files.js";
import { GreeterSecret, SessionSecrets, loopbackPeerUid, originAllowed, STATE_CHANGING_METHODS } from "./CallerIdentity.js";
import {
  APP_TOKEN_COOKIE, appOrigin, appSecurityHeaders, bootPage, bootScript, classifyHost,
  experienceSecurityHeaders, fromAnotherSite, isReservedAppId, navigatedFromAnotherSite, sameOriginOnly, asSystemFile, withHeaders,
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

/**
 * The session of the system pages: never readable by page script, never sent for another site. It has no end of
 * its own: the token inside expires, and only the login being over ends the right to renew it (SessionRouter).
 */
function sessionCookie(token) {
  return `appmage_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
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
  constructor({ coreAssets, loginAssets, registry, sessions, applicationPackages = [], appsRoot, proxy = proxyUnix, relay = new WebSocketRelay(), greeterSecret = new GreeterSecret(), sessionSecrets = null, peerUid = loopbackPeerUid, accountFiles = null, installedApps = null }, appServer = null) {
    super(appServer);
    this.appRoots = new Map(); // "<uid>:<id>" -> { version, root, at } | { version, pending }
    this.port = Number(process.env.APPMAGE_GATEWAY_PORT) || 7070;
    this.greeterSecret = greeterSecret;
    // Beside the active-session files, which the gateway also keeps in /run.
    this.sessionSecrets = sessionSecrets || new SessionSecrets(sessions?.capabilityRoot ? { root: path.join(dirname(sessions.capabilityRoot), "session-secrets") } : {});
    this.peerUid = peerUid;
    this.coreAssets = coreAssets instanceof AssetServer ? coreAssets : new AssetServer({ root: coreAssets });
    this.registry = registry;
    this.sessions = sessions;
    this.proxy = proxy;
    // This process can open no account's file: the account's session does (AccountFiles.js).
    this.accountFiles = accountFiles || new AccountFiles({ proxy, socketRoot: sessions?.socketRoot });
    this.installedApps = installedApps || new SessionInstalledApps(this.accountFiles);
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
    // AssetServer's existing realpath+isInside canonicalization is what
    // actually enforces "only inside this root, no traversal" -- serving
    // an arbitrary CLIENT-SUPPLIED absolute path directly (instead of a
    // fixed root + relative suffix, as done here and in
    // ExperienceRuntimeService's matching `projectUrlBase` computation)
    // would defeat that guarantee, which is why this stays a second fixed
    // AssetServer root instead of a generic passthrough.
    //
    // Whose projects: the caller's, by the kernel's word (#experienceHost). An unresolvable caller is
    // refused; there is no fallback account. The files come from that account's session.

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
    // two document: only what root has proven (SharedStores), by its hash.
    this.experienceAssetCache = new SharedAssetServer();
  }

  /** The caller's uid: its session identity, else the loopback peer (same rule as Experience projects). */
  async callerUid(request, nativeServer) {
    let raw = null;
    try { raw = (await this.resolveIdentity(request, undefined, nativeServer))?.uid; } catch { raw = null; }
    if (raw == null) {
      try { raw = await this.peerUid(nativeServer?.requestIP?.(request), this.port); } catch { raw = null; }
    }
    const uid = (typeof raw === "number" || typeof raw === "string") && /^\d{1,10}$/.test(String(raw)) ? Number(raw) : NaN;
    return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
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
        const identity = scope.kind === "app" ? await this.appIdentity(request, scope) : await this.resolveIdentity(request, undefined, nativeServer);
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
  async resolveIdentity(request, scope, nativeServer) {
    try {
      return await this.sessions.resolve(request, scope, async () => this.peerUid(nativeServer?.requestIP?.(request), this.port));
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

  async fetch(request, nativeServer) {
    try {
      const url = new URL(request.url);
      const scope = classifyHost(request, this.port);
      if (scope.kind === "invalid") return gatewayErrorResponse(notFound());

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
      if (scope.kind === "app") return await this.#appHost(request, url, scope);
      if (scope.kind === "experience") return await this.#experienceHost(request, url, nativeServer);
      // A website (or a sandboxed frame, Origin "null") can send a simple
      // POST to localhost without a preflight. Its side effects would run even
      // though it cannot read the reply, so any foreign Origin is refused
      // before routing (audit U1).
      if (STATE_CHANGING_METHODS.has(request.method) && !originAllowed(request, this.port)) {
        return gatewayErrorResponse(forbidden("Cross-origin request refused"));
      }
      // A website never opens or frames anything here. The Browser refuses such loads itself
      // (shell/src/tab_policy.rs); this is the gateway's own answer.
      if (navigatedFromAnotherSite(request)) {
        this.log.warn("Refused a page load from another site", { route: url.pathname.split("/").slice(0, 3).join("/") });
        return gatewayErrorResponse(forbidden("Cross-origin request refused"));
      }

      if (url.pathname === "/api/session/refresh" && request.method === "POST") {
        const ttlMs = sessionTtlMs();
        const { identity, token } = await this.sessions.refreshCapability(request, Date.now() + ttlMs);
        return Response.json({
          success: true,
          // A page has it as its cookie; only a program that sent its token itself gets the new one back.
          ...((request.headers.get("authorization") || "").startsWith("Bearer ") ? { sessionToken: token } : {}),
          expiresIn: Math.floor(ttlMs / 1000),
          uid: identity.uid,
        }, {
          headers: {
            "cache-control": "no-store",
            "set-cookie": sessionCookie(token),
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
        if (res) return asSystemFile(res, "/index.html");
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

      // 4.2 A user's own EDITABLE Experience project tree is served on the Experience host only
      // (#experience below): its pages and modules never load on the system origin.
      if (url.pathname.startsWith("/experience-project/")) return gatewayErrorResponse(notFound());

      // 4.3 Serve the OS Asset Engine's local content-addressed cache (see
      // the experienceAssetCache comment in the constructor above) --
      // gives sdk/asset-set.js's loadModel() a same-origin http(s) URL for
      // a resolved asset's localPath instead of an unloadable file:// one.
      if (url.pathname.startsWith("/experience-asset-cache/")) {
        const res = await this.experienceAssetCache.serve(url.pathname.slice("/experience-asset-cache".length), request);
        if (res) return new Response(res.body, { status: res.status, headers: makeInert(new Headers(res.headers)) });
      }

      // 4.5 Serve chat media files and blobs from the caller's own data home (the resolver's;
      // inside the person's home since 0.3 -- user-home-persistence.md section 1b).
      if (url.pathname.startsWith("/api/chat/media/") || url.pathname.startsWith("/api/blobs/")) {
        // Found by the caller's uid, which every page the person opens shares: first-party pages only.
        if (fromAnotherSite(request)) throw forbidden("Cross-origin request refused");
        const media = url.pathname.startsWith("/api/chat/media/");
        const uid = await this.callerUid(request, nativeServer);
        const name = url.pathname.slice(media ? "/api/chat/media/".length : "/api/blobs/".length);
        const file = uid === null ? null : await this.accountFiles.serve(uid, media ? "chat-media" : "chat-blobs", `/${name}`, request);
        if (file) return new Response(file.body, { status: file.status, headers: makeInert(new Headers(file.headers)) });
        return gatewayErrorResponse(notFound());
      }



      // User files belong to the authenticated session, not the gateway.
      // The gateway has PrivateTmp and cannot see the session's /tmp files;
      // the session handler also supplies MIME and HTTP Range responses.
      if (url.pathname === "/api/files/stream" || url.pathname === "/api/media/stream") {
        const identity = await this.resolveIdentity(request, undefined, nativeServer);
        if (url.pathname === "/api/media/stream") {
          const streamUrl = new URL(request.url);
          streamUrl.pathname = "/api/files/stream";
          return await this.proxy(new Request(streamUrl, request), identity.socket, identity);
        }
        return await this.proxy(request, identity.socket, identity);
      }

      // 5. Serve local core client assets (assets, core, components, appearance, layouts, etc.)
      const res = await this.coreAssets.serve(url.pathname, request);
      if (res) return asSystemFile(res, url.pathname);

      // 6. App route handler
      const appMatch = APP_ROUTE.exec(url.pathname);
      if (appMatch) return await this.#app(request, appMatch[1], appMatch[2] || "/");

      // 7. Proxy everything else to user session socket (unhandled assets, dynamic API, /rpc, /readyz)
      const identity = await this.resolveIdentity(request, undefined, nativeServer);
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
   * - the account itself (appmage-session-token, when the greeter did not pass
   *   a token): its own token, same reuse rule, and only with the account's
   *   session secret (SessionSecrets). The same uid alone is not proof of being
   *   the person's session: installed apps run under it too.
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

    const greeterUid = (await this.sessions.greeterAccount?.()) ?? null;
    const isRoot = callerUid === 0;
    const isGreeter = greeterUid !== null && callerUid === greeterUid;
    const isSelf = userEntry !== null && callerUid === userEntry.uid;
    if (!isRoot && !isGreeter && !isSelf) {
      this.log.warn("Refused session-token request", { callerUid, username });
      return refuse("Unauthorized greeter token request.", 401, "UNAUTHORIZED");
    }
    if (isSelf && !isRoot && !(await this.sessionSecrets.matches(callerUid, params.sessionSecret))) {
      this.log.info("Session token requested without the account's session secret", { callerUid });
      return refuse("Read the account's session secret and ask again with it.", 403, "SESSION_SECRET_REQUIRED");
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
    if (result?.ok) {
      const files = this.#appFiles(app.id, caller.uid, result);
      if (files) return files;
    }
    const code = result?.code || frame?.error?.code || "APP_FILES_UNAVAILABLE";
    if (code === "APP_DISABLED") throw forbidden(result?.error || "This app is turned off");
    if (code === "NOT_FOUND") throw notFound("App is not installed");
    if (code === "APP_DAMAGED") throw new GatewayError(409, code, "The app's files are damaged; install it again");
    throw new GatewayError(502, code, "The app's files are not available");
  }

  /** The app's files of one version. The session says which version is current and whether it is a mounted image. */
  #appFiles(appId, uid, { version, image }) {
    const slot = Number(version);
    if (!Number.isSafeInteger(slot) || slot < 1) return null;
    const area = image === true ? "app-image" : "app-folder";
    return { serve: (pathname, request) => this.accountFiles.serve(uid, area, `/${appId}/${slot}${pathname}`, request) };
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
      const files = await this.appFileRoot(app, caller);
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
        return secure(await this.accountFiles.serve(uid, "experience-projects", url.pathname.slice("/experience-project".length), request) || gatewayErrorResponse(notFound()));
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
