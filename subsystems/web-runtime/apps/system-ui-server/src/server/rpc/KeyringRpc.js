import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom } from "../helpers/agent-actor.js";

export default class KeyringRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Browser", "org.appmage.Wallet"];

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get list of all registered keyring databases",
    schema: z.object({}).optional()
  })
  async getDatabases() {
    const service = await this.appServer.getService("KeyringService");
    return service.getDatabases();
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Wallet: start a new, empty default keyring when its key cannot be opened on this computer (a home restored onto another computer or a reinstalled system). Keeps the old keyring files beside it; deletes nothing. Human-only.",
    schema: z.object({}).optional()
  })
  async resetUnavailableDefault(_params, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.resetUnavailableDefault({ actor: actorFrom(context?.actor) });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    description: "Create a new encrypted database file",
    schema: z.object({
      name: z.string(),
      path: z.string(),
      passphrase: z.string()
    })
  })
  async createDatabase({ name, path, passphrase }) {
    const service = await this.appServer.getService("KeyringService");
    return service.createDatabase({ name, path, passphrase });
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only",
    description: "Register an existing database file",
    schema: z.object({
      name: z.string(),
      path: z.string()
    })
  })
  async addDatabase({ name, path }) {
    const service = await this.appServer.getService("KeyringService");
    return service.addDatabase({ name, path });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    description: "Unregister a database file (keeps it on disk)",
    schema: z.object({
      path: z.string()
    })
  })
  async removeDatabase({ path }) {
    const service = await this.appServer.getService("KeyringService");
    return service.removeDatabase({ path });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    sensitive: true,
    description: "Unlock an encrypted database",
    schema: z.object({
      path: z.string(),
      passphrase: z.string().optional().describe("Not for the default keyring: it opens with its own key")
    })
  })
  async unlockDatabase({ path, passphrase }) {
    const service = await this.appServer.getService("KeyringService");
    return service.unlockDatabase({ path, passphrase });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    description: "Lock a database, clearing plain secrets from RAM",
    schema: z.object({
      path: z.string()
    })
  })
  async lockDatabase({ path }) {
    const service = await this.appServer.getService("KeyringService");
    return service.lockDatabase({ path });
  }

  @rpcMethod({ risk: "read", paths: { path: "none" }, permission: "system-only",
    sensitive: true,
    description: "List the credentials of an unlocked database: labels, attributes and whether a password is stored. Never the stored values (those need the person's own login password, revealSecret).",
    schema: z.object({
      path: z.string()
    })
  })
  async getSecrets({ path }) {
    const service = await this.appServer.getService("KeyringService");
    return service.listCredentials({ path });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    sensitive: true,
    risk: "privileged",
    description: "Wallet: the person types their own login password before a saved password is shown or copied; a match opens a 2-minute grant for that window. Human-only.",
    schema: z.object({ password: z.string().max(1024), windowId: z.string().min(1).max(128) }).strict()
  })
  async confirmOwnPassword({ password, windowId }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.confirmOwnPassword({ password, windowId }, { actor: actorFrom(context?.actor), socket: this.socket });
  }

  @rpcMethod({ paths: { path: "none", destination: "write" }, permission: "system-only", agent: false,
    sensitive: true,
    risk: "privileged",
    description: "Wallet: export an unlocked keyring to a new file in the person's home, locked with a passphrase they choose, to open it on another computer or after a reinstall (Open Keyring). Needs a live grant from confirmOwnPassword. Human-only.",
    schema: z.object({ path: z.string().max(4096), destination: z.string().min(1).max(4096), passphrase: z.string().min(12).max(1024), grant: z.string().max(256).optional(), windowId: z.string().max(128).optional() }).strict()
  })
  async exportDatabase({ path, destination, passphrase, grant, windowId }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.exportDatabase({ path, destination, passphrase, grant, windowId }, { actor: actorFrom(context?.actor), socket: this.socket });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only", agent: false,
    sensitive: true,
    risk: "read",
    description: "Wallet: one saved password, for the person's own eyes or clipboard, only with a live grant from confirmOwnPassword. Human-only.",
    schema: z.object({ path: z.string().max(4096), itemId: z.string().max(256), grant: z.string().max(256).optional(), windowId: z.string().max(128).optional() }).strict()
  })
  async revealSecret({ path, itemId, grant, windowId }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.revealSecret({ path, itemId, grant, windowId }, { actor: actorFrom(context?.actor), socket: this.socket });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Wallet: end this window's show/copy grant (the window closed or its grace ran out).",
    schema: z.object({ grant: z.string().max(256) }).strict()
  })
  async endRevealGrant({ grant }) {
    const service = await this.appServer.getService("KeyringService");
    return service.endRevealGrant({ grant }, { socket: this.socket });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    sensitive: true,
    description: "Save or update a secret card",
    schema: z.object({
      path: z.string(),
      item: z.object({
        id: z.string().optional(),
        label: z.string(),
        secret: z.string(),
        attributes: z.record(z.string()).optional(),
        created: z.number().optional()
      }),
      keepSecret: z.boolean().optional()
    })
  })
  async saveSecret({ path, item, keepSecret }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.saveCredential({ path, item, keepSecret: keepSecret === true }, { actor: actorFrom(context?.actor) });
  }

  @rpcMethod({ paths: { path: "none", file: "read" }, permission: "system-only", agent: false,
    sensitive: true,
    risk: "privileged",
    description: "Wallet: read, once, a CSV file exported by another password manager or browser and say how many logins it holds. Nothing is saved yet and no value is returned. Human-only.",
    schema: z.object({ path: z.string().max(4096), file: z.string().min(1).max(4096), windowId: z.string().min(1).max(128) }).strict()
  })
  async readLoginImport({ path, file, windowId }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.readLoginImport({ path, file, windowId }, { actor: actorFrom(context?.actor), socket: this.socket });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Wallet: save the logins of the import file that was read (replace: also take the file's password where another one is saved). Human-only.",
    schema: z.object({ importId: z.string().max(128), windowId: z.string().min(1).max(128), replace: z.boolean().optional() }).strict()
  })
  async finishLoginImport({ importId, windowId, replace }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.finishLoginImport({ importId, windowId, replace: replace === true }, { actor: actorFrom(context?.actor), socket: this.socket });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Wallet: forget the import file that was read; nothing is saved.",
    schema: z.object({ importId: z.string().max(128), windowId: z.string().min(1).max(128) }).strict()
  })
  async cancelLoginImport({ importId, windowId }) {
    const service = await this.appServer.getService("KeyringService");
    return service.cancelLoginImport({ importId, windowId }, { socket: this.socket });
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    description: "Delete a secret card by ID",
    schema: z.object({
      path: z.string(),
      itemId: z.string()
    })
  })
  async deleteSecret({ path, itemId }) {
    const service = await this.appServer.getService("KeyringService");
    return service.deleteSecret({ path, itemId });
  }

  @rpcMethod({ paths: { source: "none" }, permission: "system-only",
    risk: "local-write",
    description: "Wallet reports that a stored secret is shown on screen (open) or hidden again; while shown, the Assistant's screen captures and text recognition refuse.",
    schema: z.object({
      open: z.boolean(),
      source: z.string().max(80).optional()
    })
  })
  async reportSecretOnScreen({ open, source }) {
    const service = await this.appServer.getService("KeyringService");
    return service.reportSecretOnScreen({ open, source });
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Wallet takes the Assistant's pending request to show one secret (keyring and name only, never a value); the person then approves the reveal in Wallet."
  })
  async takeRevealRequest() {
    const service = await this.appServer.getService("KeyringService");
    return service.takeRevealRequest();
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Submit a user decision to a suspended authorization prompt. Human-only.",
    schema: z.object({
      promptId: z.string(),
      action: z.enum(["allow", "deny"]),
      duration: z.enum(["once", "always"]),
      passphrase: z.string().optional()
    })
  })
  async respondToPrompt({ promptId, action, duration, passphrase }, context) {
    const service = await this.appServer.getService("KeyringService");
    return service.respondToPrompt({ promptId, action, duration, passphrase }, { actor: actorFrom(context?.actor) });
  }
}
