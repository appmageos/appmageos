import { BaseMiddleware } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class OSSession extends BaseMiddleware {
  async initialize() {
    this.sessionService = await this.appServer.getService("OSSessionService");
    this.log.info("OSSession Middleware initialized");
  }

  async execute(rpcRequest) {
    const { socket, context = {}, sessionToken, req } = rpcRequest;
    const headerToken = req?.headers?.["x-os-session-token"] || req?.headers?.["x-session-token"];
    const token = context.osSessionToken || sessionToken || headerToken || null;
    let session = this.sessionService.verifyToken(token);

    if (!session) {
      const GREETD_CONFIG_PATH = "/etc/greetd/config.toml";
      const fs = await import("fs");
      if (fs.existsSync(GREETD_CONFIG_PATH)) {
        try {
          const content = fs.readFileSync(GREETD_CONFIG_PATH, "utf8");
          const lines = content.split("\n");
          let inInitialSession = false;
          let autologinUser = null;
          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed === "[initial_session]") {
              inInitialSession = true;
            } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
              inInitialSession = false;
            } else if (inInitialSession) {
              if (trimmed.startsWith("user")) {
                const match = trimmed.match(/user\s*=\s*"(.*)"/);
                if (match) {
                  autologinUser = match[1];
                  break;
                }
              }
            }
          }
          if (autologinUser) {
            const identity = await this.appServer.getService("OSIdentityService");
            const user = identity?.resolveUserByName(autologinUser);
            if (user) {
              const result = this.sessionService.createSessionForUser(user);
              session = result.session;
              context.osSessionToken = result.token;
              if (typeof socket.emit === "function") {
                socket.emit("session-update", result.token);
              }
            }
          }
        } catch (e) {
          this.log.warn("Failed to resolve autologin session:", e);
        }
      }
    }

    const effectiveSession = session || {
      userId: "public",
      username: "public",
      roles: ["public"],
      sessionType: "public"
    };

    socket.session = {
      ...(socket.session || {}),
      userId: effectiveSession.userId,
      user: {
        userId: effectiveSession.userId,
        username: effectiveSession.username,
        uid: effectiveSession.uid,
        gid: effectiveSession.gid,
        home: effectiveSession.home,
        runtimeDir: effectiveSession.runtimeDir,
        role: effectiveSession.roles?.[0] || "public",
        roles: effectiveSession.roles || ["public"]
      },
      roles: effectiveSession.roles || ["public"],
      sessionType: effectiveSession.sessionType
    };

    if (typeof socket.join === "function" && effectiveSession.userId && effectiveSession.userId !== "public") {
      socket.join(`userId:${effectiveSession.userId}`);
    }

    const store = this.appServer.getContextManager().getStore();
    if (store) {
      store.userId = effectiveSession.userId;
      store.user = socket.session.user;
      store.osUser = effectiveSession.uid !== null && effectiveSession.uid !== undefined
        ? {
            userId: effectiveSession.userId,
            username: effectiveSession.username,
            uid: effectiveSession.uid,
            gid: effectiveSession.gid,
            home: effectiveSession.home,
            runtimeDir: effectiveSession.runtimeDir,
            roles: effectiveSession.roles || ["public"]
          }
        : null;
      store.roles = effectiveSession.roles || ["public"];
      store.sessionType = effectiveSession.sessionType;
    }
  }

  async filter(rpcResponse) {
    return rpcResponse;
  }
}
