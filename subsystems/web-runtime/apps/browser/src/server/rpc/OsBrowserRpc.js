import path from "node:path";
import { BaseRpc, freeSpaceAt, rpcMethod, z } from "@appmage/app-sdk/server";

import { BrowserLoginStore } from "../BrowserLoginStore.js";

export default class OsBrowserRpc extends BaseRpc {
  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "privileged",
    description: "Ask Wallet to unlock the default database for the person in Browser.",
    schema: z.object({}).strict()
  })
  async unlockLogins() {
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).unlock();
  }

  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "read",
    description: "List saved account metadata for a Browser profile, optionally restricted to one origin.",
    schema: z.object({ profileId: z.string().max(36), origin: z.string().max(2048).optional() }).strict()
  })
  async listLogins(params) {
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).list(params);
  }

  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "read",
    description: "Decide whether a Browser submission needs a save or update prompt.",
    schema: z.object({ profileId: z.string().max(36), origin: z.string().max(2048),
      username: z.string().max(1024), password: z.string().min(1).max(16384) }).strict()
  })
  async loginOffer(params) {
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).loginOffer(params);
  }

  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "local-write",
    description: "Save a login approved in Browser for this profile, site and account.",
    schema: z.object({ profileId: z.string().max(36), origin: z.string().max(2048),
      username: z.string().max(1024), password: z.string().min(1).max(16384) }).strict()
  })
  async saveLogin(params) {
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).save(params);
  }

  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "local-write",
    description: "Remove one confirmed Browser login for this profile and site.",
    schema: z.object({ profileId: z.string().max(36), origin: z.string().max(2048), id: z.string().min(1).max(256) }).strict()
  })
  async deleteLogin(params) {
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).remove(params);
  }

  @rpcMethod({ permission: "system-only", sensitive: true, agent: false, risk: "privileged",
    description: "Apply the account chosen by the person in Browser to the same active login form.",
    schema: z.object({ profileId: z.string().max(36), origin: z.string().max(2048), id: z.string().min(1).max(256),
      username: z.string().max(1024), tabId: z.string().min(1).max(256), windowInstanceId: z.string().min(1).max(256),
      nonce: z.string().uuid() }).strict()
  })
  async fillLogin(params, context) {
    if (context?.actor || !this.socket?.id) return { success: false };
    const controller = await this.appServer.getService("BrowserControllerService");
    const keyring = await this.appServer.getService("KeyringService");
    return new BrowserLoginStore(keyring).fill(params, {
      socket: this.socket, clients: controller.clients, signal: context.signal,
      ownsWindow: () => controller.ownsWindow(this.socket, params.windowInstanceId)
    });
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read", paths: { path: "read" },
    description: "Free space where Browser is about to save a download.",
    schema: z.object({ path: z.string().min(1).max(4096).refine(value => path.isAbsolute(value)) }).strict()
  })
  async downloadSpace({ path: target }) {
    const { availableBytes } = await freeSpaceAt(path.dirname(target), { nearestExisting: true });
    return { availableBytes };
  }

  @rpcMethod({ permission: "system-only", destinations: { url: "fetch" },
    description: "Open a URL in a new tab of the open Browser (it starts the Browser if needed); privateMode opens a private window.",
    schema: z.object({
      url: z.string().optional().default("https://duckduckgo.com"),
      privateMode: z.boolean().optional().default(false)
    })
  })
  async openTab({ url, privateMode }, context) {
    // Instantiate the controller before launching the window so its Socket.IO
    // listeners cannot miss the browser's first registration event.
    await this.appServer.getService("BrowserControllerService");
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const launchResult = await registry.launchApp("org.appmage.Browser", {
      url,
      incognito: privateMode,
      // A tab in the open Browser (the URL reaches it as app:open-tab); a new window
      // only for a private tab, which never shares one.
      startupIntent: privateMode ? "new" : "default",
      context
    });

    return {
      success: true,
      url,
      launchResult
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List currently tracked browser tabs and windows.",
    schema: z.object({}).optional()
  })
  async listTabs() {
    const service = await this.appServer.getService("BrowserControllerService");
    return { tabs: service.listTabs() };
  }

  @rpcMethod({ permission: "system-only", destinations: { url: "fetch" },
    description: "Navigate a browser tab to a specified URL.",
    schema: z.object({
      tabId: z.string(),
      url: z.string()
    })
  })
  async navigateTab({ tabId, url }) {
    const service = await this.appServer.getService("BrowserControllerService");
    await service.command(tabId, "navigate", { url });
    return { success: true, tabId, url };
  }

  @rpcMethod({ permission: "system-only",
    // An arbitrary script could read a saved login from a filled field.
    agent: false, sensitive: true,
    risk: "outward", evidence: "result",
    description: "Execute arbitrary JavaScript in the specified browser tab (development images only). For reading and using pages, the Browser app's browser.page.* commands.",
    schema: z.object({
      tabId: z.string(),
      script: z.string()
    })
  })
  async evaluateJs({ tabId, script }, context) {
    if (context?.actor) throw new Error("Raw page evaluation is unavailable to agents.");
    const service = await this.appServer.getService("BrowserControllerService");
    service.assertEnabled();
    if (!await service.isDevelopmentImage()) throw new Error("Raw page evaluation requires a development image.");
    const response = await service.command(tabId, "evaluate_js", { script });
    return { tabId, result: response.result ?? null };
  }

  @rpcMethod({ permission: "system-only",
    description: "Close a browser tab by ID.",
    schema: z.object({
      tabId: z.string()
    })
  })
  async closeTab({ tabId }) {
    const service = await this.appServer.getService("BrowserControllerService");
    await service.command(tabId, "close_tab");
    return { success: true, tabId };
  }
}
