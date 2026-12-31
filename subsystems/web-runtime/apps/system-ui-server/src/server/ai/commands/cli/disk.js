// `disk`: this computer's drive encryption (disk-encryption-and-home-storage.md §7) and the USB sticks, cards and external
// disks that are plugged in (removable-media.md), one definition
// for os-cfg and the Assistant's `os` tool (CliGroup.js). `status` is DiskProtectionRpc.getStatus:
// whether the drive is encrypted and unlocks by itself, never the key.
//
// Showing the recovery key, making a new one and turning automatic unlock back on are deliberately
// commands on NEITHER side: machine secret, human-only (D3). They exist only as Settings ›
// Security's buttons (DiskProtectionRpc, agent: false, a fresh administrator approval each time).
import { asksAgain, defineCliGroup } from "./CliGroup.js";

export const DISK_CLI = defineCliGroup({
  namespace: "disk",
  rpcClass: "DiskProtectionRpc",
  description: "This computer's drive encryption; USB sticks and external disks: list, open, eject",
  commands: {
    status: { description: "Whether this computer's drive is encrypted and unlocks by itself at startup", risk: "read",
      intents: ["is my drive encrypted", "is this computer encrypted", "is my home folder encrypted", "are my files encrypted"],
      rpc: "getStatus", params: () => ({}) },
    removable: { rpcClass: "RemovableMediaRpc", description: "USB sticks, cards and external disks plugged in now, their folders and state", risk: "read",
      intents: ["is my usb stick there", "what usb drives are connected", "where is my usb stick", "can I remove the usb stick now"],
      rpc: "list", params: () => ({}) },
    open: { rpcClass: "RemovableMediaRpc", description: "Open a plugged-in USB stick, card or external disk by name or id; unusual formats ask the person", risk: "local-write",
      allowance: asksAgain("opens a disk that someone may just have plugged in"), intents: ["open my usb stick", "mount the usb drive"],
      args: [{ name: "disk", path: "none" }], examples: [{ cmd: "disk open \"Holiday photos\"" }], rpc: "open", params: (input) => ({ disk: input.disk }) },
    eject: { rpcClass: "RemovableMediaRpc", description: "Eject a USB stick or external disk by name or id; pull it out only if safeToRemove is true", risk: "local-write",
      allowance: asksAgain("closes a disk that the person may be using"), intents: ["eject the usb stick", "safely remove the usb drive", "unmount my usb drive"],
      args: [{ name: "disk", path: "none" }], examples: [{ cmd: "disk eject \"Holiday photos\"" }], rpc: "eject", params: (input) => ({ disk: input.disk }) },
  },
});
