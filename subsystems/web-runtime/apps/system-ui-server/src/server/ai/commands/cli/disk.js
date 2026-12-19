// `disk`: this computer's drive encryption (disk-encryption-and-home-storage.md §7), one definition
// for os-cfg and the Assistant's `os` tool (CliGroup.js). `status` is DiskProtectionRpc.getStatus:
// whether the drive is encrypted and unlocks by itself, never the key.
//
// Showing the recovery key, making a new one and turning automatic unlock back on are deliberately
// commands on NEITHER side: machine secret, human-only (D3). They exist only as Settings ›
// Security's buttons (DiskProtectionRpc, agent: false, a fresh administrator approval each time).
import { defineCliGroup } from "./CliGroup.js";

export const DISK_CLI = defineCliGroup({
  namespace: "disk",
  rpcClass: "DiskProtectionRpc",
  description: "This computer's drive encryption: whether it is encrypted and unlocks by itself",
  commands: {
    status: { description: "Whether this computer's drive is encrypted and unlocks by itself at startup", risk: "read",
      intents: ["is my drive encrypted", "is this computer encrypted", "is my home folder encrypted", "are my files encrypted"],
      rpc: "getStatus", params: () => ({}) },
  },
});
