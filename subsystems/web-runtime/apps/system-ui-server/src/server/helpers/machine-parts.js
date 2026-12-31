// The programs and files of the image that a device of a virtual machine needs, one row per device a person can switch on.
// The availability resolver (availability.js) answers `feature:<name>` from this list, so a switch that can't work says why, and
// scripts/check-machine-parts.py reads the same rows: the build fails when a package or its file is not in the image, or when
// Machines hands the engine a device that no row here (or ENGINE_OWN there) explains.
// Spec: project/docs/architecture/specs/first-run-experience-and-connectivity.md §5a.
import { access } from "node:fs/promises";
import path from "node:path";

/** Without the program that runs virtual machines nothing can be said about its parts: that is another problem. */
export const MACHINE_ENGINE = "/usr/bin/qemu-system-x86_64";

export const MACHINE_PARTS = Object.freeze({
  machineTpm: { package: "swtpm", file: "/usr/bin/swtpm", words: "This version of AppMageOS has no security chip (TPM) for virtual machines. Update AppMageOS, then try again." },
  machineUsb: { package: "qemu-hw-usb-host", file: "/usr/lib/qemu/hw-usb-host.so", words: "This version of AppMageOS can't give USB devices to virtual machines. Update AppMageOS, then try again." },
  machineSecureBoot: { package: "edk2-ovmf", file: "/usr/share/edk2/x64/OVMF_CODE.secboot.4m.fd", words: "This version of AppMageOS has no Secure Boot for virtual machines. Update AppMageOS, then try again." },
  machineGraphics: { package: "qemu-hw-display-virtio-vga-gl", file: "/usr/lib/qemu/hw-display-virtio-vga-gl.so", words: "This version of AppMageOS has no 3D graphics for virtual machines. Update AppMageOS, then try again." },
  machineScreen: { package: "qemu-ui-egl-headless", file: "/usr/lib/qemu/ui-egl-headless.so", words: "This version of AppMageOS has no 3D graphics for virtual machines. Update AppMageOS, then try again." },
});

/** The part NAME is not in this system although the engine is. False when it can't be told. ROOT is for tests. */
export async function machinePartMissing(name, root = "/") {
  const part = MACHINE_PARTS[name];
  const there = file => access(path.join(root, file)).then(() => true, error => (error.code === "ENOENT" ? false : null));
  return Boolean(part) && await there(part.file) === false && await there(MACHINE_ENGINE) === true;
}

/** What a machine that is to be made needs of these: names for available("feature:<name>"). A container uses none of them. */
export function machineFeatures(spec = {}) {
  if (spec.runtimeType !== "incus-vm") return [];
  return [
    ...(spec.security?.tpm ? ["machineTpm"] : []),
    ...(spec.security?.secureboot ? ["machineSecureBoot"] : []),
    ...(spec.usbDevices?.length ? ["machineUsb"] : []),
    ...(spec.hardware?.gpu?.type === "virgl" ? ["machineGraphics", "machineScreen"] : []),
  ];
}
