import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { verifyOwnPassword } from "../helpers/own-password.js";
import { runPasswordHelper } from "../../../../user-session-server/src/runtime-kit/password-helper.js";
import { timingSafeEqual } from "node:crypto";

export default class AuthRpc extends BaseRpc {
  @rpcMethod({ permission: "system-only", agent: false,
    sensitive: true,
    description: "Authenticate username and password",
    schema: z.object({
      username: z.string(),
      password: z.string()
    })
  })
  async authenticate({ username, password }) {
    this.log.info(`Authenticating user '${username}'`);
    try {
      if (process.getuid && process.getuid() !== 0) {
        this.log.info(`Delegating authentication for '${username}' to root framework service on port 7070`);
        const response = await fetch("http://localhost:7070/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            method: "AuthRpc.authenticate",
            params: { username, password },
            id: 1
          })
        });
        if (!response.ok) {
          this.log.error(`Delegation failed with status ${response.status}`);
          return { success: false };
        }
        const data = await response.json();
        if (data.error) {
          this.log.error("Delegation returned error:", data.error);
          return { success: false };
        }
        return { success: !!data.result?.success };
      }

      // Password on stdin, never argv (readable by every local user through /proc).
      const { code } = await runPasswordHelper(username, password);
      const result = { status: code };
      if (result.status === 0) {
        try {
          const osConfig = await this.appServer.getService("OSConfigurationService");
          await osConfig.recordLastLoginUser(username);
        } catch {}
      }
      return { success: result.status === 0 };
    } catch (err) {
      this.log.error("Authentication execution failed:", err);
      return { success: false };
    }
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Issue an OS session token after native greetd/PAM authentication has succeeded.",
    schema: z.object({
      username: z.string(),
      greeterSecret: z.string().optional()
    })
  })
  async issueGreetdSessionToken({ username, greeterSecret }) {
    // Fail closed (audit U2). Real minting is done by the gateway,
    // which checks the caller's kernel UID; a session runtime never holds the
    // greeter secret, so this path refuses unless one is explicitly configured.
    const expectedSecret = process.env.APPMAGE_GREETER_TOKEN_SECRET || "";
    const given = Buffer.from(String(greeterSecret || ""));
    const expected = Buffer.from(expectedSecret);
    if (expected.length < 32 || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new Error("Unauthorized greeter token request.");
    }

    try {
      const osConfig = await this.appServer.getService("OSConfigurationService");
      await osConfig.recordLastLoginUser(username);
    } catch {}

    const identity = await this.appServer.getService("OSIdentityService");
    const sessions = await this.appServer.getService("OSSessionService");
    const user = identity.resolveUserByName(username);
    const { token, session } = sessions.createSessionForUser(user, { sessionType: "desktop" });
    return {
      success: true,
      sessionToken: token,
      user: {
        userId: session.userId,
        username: session.username,
        uid: session.uid,
        gid: session.gid,
        home: session.home,
        roles: session.roles
      }
    };
  }

  @rpcMethod({ permission: "system-only", agent: false,
    sensitive: true,
    description: "Unlock session",
    schema: z.object({
      password: z.string()
    })
  })
  async unlock({ password }) {
    this.log.info("Unlock check triggered.");
    return verifyOwnPassword(this.appServer, password);
  }

  @rpcMethod({ permission: "system-only",
    description: "Retrieves client-side configuration",
    schema: z.object({})
  })
  async getClientConfig() {
    return {
      appName: "AppMageOS",
      runtimeMode: "development",
      session: {
        cookieName: "appmage_session",
        sessionTokenName: "sessionToken",
        subscriptionId: null,
        serviceCode: null
      },
      auth: {
        login: {
          route: "/login"
        }
      },
      onboarding: { enabled: false },
      translations: {},
      themes: {
        defaultLight: "appmageos-light",
        defaultDark: "appmageos-dark"
      },
      permissions: {},
      reactiveData: { dataSets: {} }
    };
  }

  @rpcMethod({ permission: "system-only",
    description: "Checks if the current session is still valid.",
    schema: z.object({})
  })
  async isLoggedIn() {
    if (this.socket?.session?.user) {
      const u = this.socket.session.user;
      return {
        isLoggedIn: true,
        user: {
          _id: u.userId || `unix:${u.uid}`,
          userId: u.userId || `unix:${u.uid}`,
          username: u.username,
          uid: u.uid,
          gid: u.gid,
          home: u.home,
          roles: u.roles
        }
      };
    }
    return { isLoggedIn: false };
  }

  @rpcMethod({ permission: "system-only",
    description: "Retrieves the role-based permissions for the current user.",
    schema: z.object({})
  })
  async getUserRolePermissions() {
    const isGreeter = this.socket?.session?.user?.roles?.includes("os:greeter") || this.socket?.session?.user?.role === "os:greeter";
    if (isGreeter) {
      return {
        routes: ["/login"],
        components: ["*"],
        rpc: [
          "AuthRpc.authenticate",
          "AuthRpc.issueGreetdSessionToken",
          "AuthRpc.unlock",
          "WallpaperRpc.getWallpapers",
          "DesktopSessionRpc.getSessionState",
          "DesktopSessionRpc.requestAction",
          "OSConfigurationRpc.getGreeterSettings",
          "OSConfigurationRpc.getLoginUsers",
          "DesktopWindowRpc.triggerShortcut",
          "DesktopWindowRpc.switchWorkspace",
          "NotificationRpc.receiveNotification",
          "DesktopWindowRpc.updateTrayItems",
          "DesktopWindowRpc.interactWithTrayItem",
          "DesktopWindowRpc.setSuperKeyState",
          "DesktopWindowRpc.getTrayMenu"
        ]
      };
    }
    return {
      routes: ["*"],
      components: ["*"],
      rpc: ["*"]
    };
  }

  @rpcMethod({ permission: "system-only",
    description: "Subscribes the current socket to authorized channels.",
    schema: z.object({})
  })
  async subscribeToAuthorizedChannels() {
    return { success: true };
  }
}
