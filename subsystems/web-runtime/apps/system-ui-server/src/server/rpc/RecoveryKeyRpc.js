import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import * as vault from "../helpers/recovery-key-vault.js";

const revealId = z.string().uuid();

// The reveal screen's side of recovery keys (helpers/recovery-key-vault.js): this computer's
// recovery key (installer Review, Settings › Security: DiskProtectionRpc) and a backup plan's
// recovery passphrase. Every method is agent: false: the Assistant can neither create nor read a
// recovery key (disk-encryption-and-home-storage.md D3).
export default class RecoveryKeyRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Settings", "org.appmage.Installer"];

  @rpcMethod({ permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "privileged",
    description: "The recovery screen takes a recovery key it was given a revealId for (this computer's recovery key, a new backup plan), once. Human-only.",
    schema: z.object({ revealId })
  })
  async take({ revealId: id }) {
    const entry = vault.take(id);
    if (!entry) throw new Error("This recovery key is no longer available.");
    return { recoveryKey: entry.key, ...entry.meta };
  }

  @rpcMethod({ permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "privileged",
    description: "A new backup plan recovery passphrase, shown before it is used (purpose backup). Human-only.",
    schema: z.object({ purpose: z.enum(["backup"]) })
  })
  async prepare({ purpose }) {
    const { revealId: id, key } = vault.prepare({ purpose });
    return { revealId: id, recoveryKey: key };
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "local-write",
    description: "Forget a prepared or untaken recovery key (the person cancelled). Human-only.",
    schema: z.object({ revealId })
  })
  async discard({ revealId: id }) {
    return { discarded: vault.discard(id) };
  }
}
