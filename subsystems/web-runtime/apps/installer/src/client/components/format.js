import { t } from "./i18n.js";

// Drive sizes in decimal gigabytes, the way drives are sold ("a 64 GB stick"), never GiB
// (first-run spec §4). The installer's own byte constants stay in bytes; only the label changes.
export const gb = value => t("{n} GB", {
  n: new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(Number(value || 0) / 1e9)
});

/**
 * A drive as the person can recognise it: its model, or, with none reported,
 * its kind and device name ("Virtual disk vda"), never "68.7 GB drive". driveName adds the size:
 * "QEMU HARDDISK · 34.4 GB". The drive picker, Review and the confirmation all use these.
 */
export function driveLabel(disk) {
  const model = String(disk?.model || "").trim();
  if (model && model !== "Unknown disk") return model;
  const device = String(disk?.path || "").split("/").pop();
  const transport = String(disk?.transport || "").toLowerCase();
  const kind = transport === "nvme" || /^nvme/.test(device) ? t("NVMe drive")
    : transport === "usb" ? t("USB drive")
    : transport === "mmc" || /^mmcblk/.test(device) ? t("Memory card")
    : /^vd/.test(device) ? t("Virtual disk")
    : t("Drive");
  return device ? `${kind} ${device}` : kind;
}

export const driveName = disk => t("{name} · {size}", { name: driveLabel(disk), size: gb(disk?.size) });

