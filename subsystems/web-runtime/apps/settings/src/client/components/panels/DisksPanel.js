import { escapeHtml } from "@appmage/app-sdk";
export default class DisksPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("DisksPanel") : (window.Logger ? new window.Logger("DisksPanel") : console));
  }

  static id = "disks";
  static label = "Disks & Partitions";
  static icon = "bi bi-device-hdd-fill";
  static position = 138;
  static adminOnly = true;
  static immediate = true;

  constructor() {
    this.inventory = null;
    this.shell = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  formatBytes(bytes) {
    if (!bytes || bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
  }

  isSystemDevice(device, allDevices = []) {
    const mounts = device.mountpoints || [];
    const hasSystemMount = mounts.some(m => m === "/" || m === "/var" || m === "/boot" || m === "/boot/efi" || m === "/efi");
    if (hasSystemMount) return true;

    // Check children
    const children = allDevices.filter(d => d.parentKernelName === device.kernelName);
    return children.some(c => (c.mountpoints || []).some(m => m === "/" || m === "/var" || m === "/boot" || m === "/boot/efi" || m === "/efi"));
  }

  async render(shell, container) {
    this.shell = shell;
    try {
      this.inventory = await shell.rpc("DiskRpc.inventory", { refresh: true });
    } catch (err) {
      this.log.warn("Failed to fetch disk inventory:", err);
      this.inventory = { devices: [], btrfs: [], filesystems: [] };
    }

    const inv = this.inventory || {};
    const allDevices = inv.devices || [];
    const btrfsPools = inv.btrfs || [];

    // Filter out virtual in-memory zram swap and loop devices
    const realDisks = allDevices.filter(d => {
      if (d.type !== "disk") return false;
      const kname = (d.kernelName || "").toLowerCase();
      if (kname.startsWith("zram") || kname.startsWith("loop")) return false;
      return true;
    });

    const internalDrives = realDisks.filter(d => !d.removable && !d.hotplug);
    const removableDrives = realDisks.filter(d => d.removable || d.hotplug);

    // Identify pool member devices
    const mainPool = btrfsPools[0] || null;
    const poolKernelNames = (mainPool?.kernelDevices || []).map(kd => kd.kernelName);
    const poolDrives = realDisks.filter(d => {
      const children = allDevices.filter(c => c.parentKernelName === d.kernelName);
      return poolKernelNames.includes(d.kernelName) || children.some(c => poolKernelNames.includes(c.kernelName));
    });

    // Eligible drives that can be attached to pool
    const attachableDrives = realDisks.filter(d => !this.isSystemDevice(d, allDevices) && !poolDrives.includes(d));

    container.innerHTML = `
      <style>
        .partition-strip {
          height: 24px;
          border-radius: var(--os-radius-sm);
          overflow: hidden;
          display: flex;
          background: var(--os-surface-3, rgba(255, 255, 255, 0.06));
          border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.1));
          gap: 2px;
          padding: 2px;
        }
        .partition-strip-part {
          height: 100%;
          border-radius: var(--os-radius-xs);
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: var(--os-text-2xs);
          font-weight: 600;
          color: #ffffff;
          padding: 0 6px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          transition: opacity var(--os-motion-duration-base);
        }
        .partition-strip-part:hover {
          opacity: 0.9;
        }
        .partition-strip-part.system-root { background: #3b82f6; }
        .partition-strip-part.system-data { background: #10b981; }
        .partition-strip-part.system-efi { background: #6366f1; }
        .partition-strip-part.user-part { background: #8b5cf6; }
        .partition-strip-part.unformatted { background: #64748b; }
      </style>

      <section class="settings-device-panel" data-testid="disks-settings-panel">
        <header class="settings-device-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div>
            <h2 data-i18n="Disks & Partitions" style="margin:0; font-size:var(--os-text-xl, 20px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${shell.t("Disks & Partitions")}
            </h2>
            <p data-i18n="Physical hard drives, storage pool expansion, partition layouts, and removable media." style="margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              ${shell.t("Physical hard drives, storage pool expansion, partition layouts, and removable media.")}
            </p>
          </div>
          <button class="settings-btn" id="btn-refresh-disks" title="${shell.t("Refresh disk inventory")}" style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm, 13px); height:36px; padding:0 14px;">
            <i class="bi bi-arrow-repeat"></i> <span data-i18n="Refresh">${shell.t("Refresh")}</span>
          </button>
        </header>

        <!-- 1. Storage Pool Expansion & Drives -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:24px;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-base, 16px); font-weight:700; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-hdd-stack-fill text-primary"></i> <span data-i18n="Unified Storage Pool & Hard Drive Expansion">${shell.t("Unified Storage Pool & Hard Drive Expansion")}</span>
              </h3>
              <p style="margin:4px 0 0; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Your storage pool combines multiple drives into a single unified space. Attach extra drives to seamlessly expand storage capacity.">
                ${shell.t("Your storage pool combines multiple drives into a single unified space. Attach extra drives to seamlessly expand storage capacity.")}
              </p>
            </div>

            <div style="display:flex; align-items:center; gap:8px;">
              ${attachableDrives.length > 0 ? `
                <button type="button" class="settings-btn settings-btn-primary" id="btn-attach-drive-modal" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs, 12px); height:32px; padding:0 12px;">
                  <i class="bi bi-plus-circle-fill"></i> <span data-i18n="Attach Drive to Pool">${shell.t("Attach Drive to Pool")}</span>
                </button>
              ` : `
                <button type="button" class="settings-btn" disabled style="opacity:0.6; font-size:var(--os-text-xs, 12px); height:32px; padding:0 12px;" title="${shell.t("Connect a secondary hard drive or USB disk to expand the pool")}">
                  <i class="bi bi-plus-circle"></i> <span data-i18n="Attach Drive to Pool">${shell.t("Attach Drive to Pool")}</span>
                </button>
              `}
            </div>
          </div>

          <!-- Pool Member List -->
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="font-size:var(--os-text-xs, 11px); font-weight:700; text-transform:uppercase; color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Drives in Storage Pool">
              ${shell.t("Drives in Storage Pool")} (${poolDrives.length || 1})
            </div>

            ${(poolDrives.length > 0 ? poolDrives : internalDrives.slice(0, 1)).map((drive, idx) => {
              const isPrimary = idx === 0 || this.isSystemDevice(drive, allDevices);
              return `
                <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 16px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color, transparent);">
                  <div style="display:flex; align-items:center; gap:12px;">
                    <i class="bi bi-device-hdd-fill text-primary" style="font-size:calc(var(--os-text-base) * 1.429);"></i>
                    <div>
                      <div style="display:flex; align-items:center; gap:8px;">
                        <strong style="font-size:var(--os-text-sm, 13px); color:var(--os-text-primary, var(--bs-heading-color));">${shell.escapeHtml(drive.model || drive.name)}</strong>
                        <span class="badge ${isPrimary ? "bg-primary" : "bg-success"}" style="font-size:calc(var(--os-text-base) * 0.714);">
                          ${isPrimary ? shell.t("Primary OS Storage") : shell.t("Expansion Drive")}
                        </span>
                      </div>
                      <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">
                        ${this.formatBytes(drive.sizeBytes)} · <code>${shell.escapeHtml(drive.path)}</code> · <span data-i18n="Bus">${shell.t("Bus")}</span>: ${escapeHtml((drive.transport || "internal").toUpperCase())}
                      </span>
                    </div>
                  </div>

                  <div>
                    ${!isPrimary ? `
                      <button type="button" class="settings-btn text-danger btn-detach-pool-drive" data-id="${escapeHtml(drive.deviceId)}" data-name="${escapeHtml(drive.name)}" style="font-size:var(--os-text-xs, 11px); height:28px; padding:0 10px;">
                        <i class="bi bi-dash-circle"></i> <span data-i18n="Safely Detach Drive">${shell.t("Safely Detach Drive")}</span>
                      </button>
                    ` : `
                      <span style="font-size:var(--os-text-xs, 11px); color:var(--os-text-secondary, var(--bs-secondary-color));">
                        <i class="bi bi-lock-fill text-primary"></i> <span data-i18n="Core Drive (Locked)">${shell.t("Core Drive (Locked)")}</span>
                      </span>
                    `}
                  </div>
                </div>
              `;
            }).join("")}
          </div>

          <!-- Pool Health & Optimization Controls in Plain Language -->
          <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; padding:12px 16px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border-radius:var(--os-radius-sm); gap:10px; margin-top:4px;">
            <div style="display:flex; align-items:center; gap:12px; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              <span><i class="bi bi-shield-check text-success"></i> <span data-i18n="Data Self-Healing: Active">${shell.t("Data Self-Healing: Active")}</span></span>
              <span><i class="bi bi-arrow-left-right text-info"></i> <span data-i18n="Auto-Rebalancing: Ready">${shell.t("Auto-Rebalancing: Ready")}</span></span>
            </div>

            <div style="display:flex; gap:8px;">
              <button type="button" class="settings-btn btn-pool-plain-action" data-action="balance" title="${shell.t("Evenly distributes files and space across all drives in your storage pool")}" style="font-size:var(--os-text-xs, 12px); height:30px; padding:0 10px;">
                <i class="bi bi-sliders"></i> <span data-i18n="Optimize Distribution">${shell.t("Optimize Distribution")}</span>
              </button>
              <button type="button" class="settings-btn btn-pool-plain-action" data-action="scrub" title="${shell.t("Checks all stored data against integrity checksums to prevent silent corruption")}" style="font-size:var(--os-text-xs, 12px); height:30px; padding:0 10px;">
                <i class="bi bi-shield-check"></i> <span data-i18n="Verify Data Integrity">${shell.t("Verify Data Integrity")}</span>
              </button>
              <button type="button" class="settings-btn btn-pool-plain-action" data-action="grow" title="${shell.t("Expands the pool boundary to fill newly enlarged drive partitions")}" style="font-size:var(--os-text-xs, 12px); height:30px; padding:0 10px;">
                <i class="bi bi-arrows-angle-expand"></i> <span data-i18n="Expand Boundary">${shell.t("Expand Boundary")}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- 2. Internal Physical Drives -->
        <div style="margin-bottom:24px;">
          <h3 style="margin:0 0 12px; font-size:var(--os-text-base, 15px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-hdd-fill text-primary"></i> <span data-i18n="Internal Physical Storage">${shell.t("Internal Physical Storage")}</span>
          </h3>

          <div class="settings-device-list" style="display:flex; flex-direction:column; gap:14px;">
            ${internalDrives.length === 0 ? `
              <div class="settings-group glass" style="padding:20px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color));">
                <span data-i18n="No internal physical storage devices detected.">${shell.t("No internal physical storage devices detected.")}</span>
              </div>
            ` : internalDrives.map(disk => this.renderDiskCard(shell, disk, allDevices, btrfsPools)).join("")}
          </div>
        </div>

        <!-- 3. External & Removable Media -->
        <div>
          <h3 style="margin:0 0 12px; font-size:var(--os-text-base, 15px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-usb-drive-fill text-success"></i> <span data-i18n="External & Removable Media">${shell.t("External & Removable Media")}</span>
          </h3>

          <div class="settings-device-list" style="display:flex; flex-direction:column; gap:14px;">
            ${removableDrives.length === 0 ? `
              <div class="settings-group glass" style="padding:20px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-sm, 13px);">
                <i class="bi bi-usb-symbol" style="font-size:calc(var(--os-text-base) * 1.714); display:block; margin-bottom:6px; opacity:0.5;"></i>
                <span data-i18n="No removable USB storage devices or external drives connected.">${shell.t("No removable USB storage devices or external drives connected.")}</span>
              </div>
            ` : removableDrives.map(disk => this.renderDiskCard(shell, disk, allDevices, btrfsPools)).join("")}
          </div>
        </div>
      </section>
    `;
  }

  renderDiskCard(shell, disk, allDevices, btrfsPools) {
    const children = allDevices.filter(d => d.parentKernelName === disk.kernelName);
    const smart = disk.health || {};
    const isRemovable = disk.removable || disk.hotplug;
    const isSystem = this.isSystemDevice(disk, allDevices);

    // Check if member of btrfs pool
    const isPoolMember = btrfsPools.some(p => (p.kernelDevices || []).some(kd => kd.kernelName === disk.kernelName || children.some(c => c.kernelName === kd.kernelName)));
    const diskTotal = disk.sizeBytes || 1;

    return `
      <div class="settings-group glass" style="padding:18px 22px; display:flex; flex-direction:column; gap:14px; border-radius:var(--os-radius-md); border:1px solid var(--os-border-color, transparent);">
        <div style="display:flex; justify-content:space-between; align-items:flex-start;">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="width:46px; height:46px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,255,255,0.08)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.714); color:var(--os-accent, var(--bs-primary));">
              <i class="${isRemovable ? "bi bi-usb-drive-fill" : "bi bi-device-hdd-fill"}"></i>
            </div>
            <div>
              <div style="display:flex; align-items:center; gap:8px;">
                <h4 style="margin:0; font-size:var(--os-text-base, 15px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
                  ${shell.escapeHtml(disk.model || disk.name)} (${this.formatBytes(disk.sizeBytes)})
                </h4>
                ${isSystem ? `
                  <span class="badge bg-primary" style="font-size:calc(var(--os-text-base) * 0.714); text-transform:uppercase;" data-i18n="Active OS Drive">
                    <i class="bi bi-shield-lock-fill"></i> ${shell.t("Active OS Drive")}
                  </span>
                ` : ""}
                ${isPoolMember ? `
                  <span class="badge bg-success" style="font-size:calc(var(--os-text-base) * 0.714);" data-i18n="Storage Pool Member">
                    <i class="bi bi-hdd-stack-fill"></i> ${shell.t("Storage Pool Member")}
                  </span>
                ` : ""}
              </div>
              <span style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:2px;">
                <code>${shell.escapeHtml(disk.path)}</code> · <span data-i18n="Bus">${shell.t("Bus")}</span>: <strong>${shell.escapeHtml((disk.transport || "internal").toUpperCase())}</strong> · <span data-i18n="Serial">${shell.t("Serial")}</span>: ${shell.escapeHtml(disk.deviceId)}
              </span>
            </div>
          </div>

          <div style="display:flex; align-items:center; gap:10px;">
            ${smart.available ? `
              <span class="badge ${smart.passed ? "bg-success" : "bg-danger"}" style="font-size:var(--os-text-xs, 12px); padding:6px 10px;" title="${smart.passed ? "SMART Health Passed" : "SMART Health Failing"}">
                <i class="bi bi-activity"></i> SMART ${smart.passed ? shell.t("Healthy") : shell.t("Failing")} (${escapeHtml(smart.temperatureCelsius || 35)}°C)
              </span>
            ` : ""}
            ${isRemovable ? `
              <button class="settings-btn btn-removable-action" data-id="${escapeHtml(disk.deviceId)}" data-action="eject" title="${shell.t("Safe Eject")}" style="font-size:var(--os-text-xs, 12px); height:32px; padding:0 12px;">
                <i class="bi bi-eject-fill"></i> <span data-i18n="Eject">${shell.t("Eject")}</span>
              </button>
            ` : ""}
            ${(isSystem || isPoolMember) ? `
              <span class="badge bg-secondary" style="font-size:var(--os-text-xs, 11px); padding:6px 10px;" title="${shell.t("Active OS root or drives attached to the storage pool cannot be formatted")}" data-i18n="Pool / System Protected">
                <i class="bi bi-lock-fill"></i> ${shell.t("Pool / System Protected")}
              </span>
            ` : `
              <button class="settings-btn text-danger btn-format-disk" data-id="${escapeHtml(disk.deviceId)}" data-name="${escapeHtml(disk.name)}" title="${shell.t("Erase & Format...")}" style="font-size:var(--os-text-xs, 12px); height:32px; padding:0 12px;">
                <i class="bi bi-trash3"></i> <span data-i18n="Format...">${shell.t("Format...")}</span>
              </button>
            `}
          </div>
        </div>

        <!-- Proportional Visual Partition Layout Strip -->
        ${children.length > 0 ? `
          <div>
            <div style="font-size:var(--os-text-xs, 11px); font-weight:700; text-transform:uppercase; color:var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom:6px;" data-i18n="Partition Layout">
              ${shell.t("Partition Layout")}
            </div>
            <div class="partition-strip">
              ${children.map(part => {
                const partPct = Math.min(100, Math.max(8, Math.round(((part.sizeBytes || 0) / diskTotal) * 100)));
                const mounts = part.mountpoints || [];
                let partClass = "user-part";
                let partLabel = part.name;

                if (mounts.includes("/")) {
                  partClass = "system-root";
                  partLabel = `${part.name} (Root EROFS)`;
                } else if (mounts.includes("/var")) {
                  partClass = "system-data";
                  partLabel = `${part.name} (/var Data)`;
                } else if (mounts.some(m => m.startsWith("/boot"))) {
                  partClass = "system-efi";
                  partLabel = `${part.name} (EFI)`;
                }

                return `
                  <div class="partition-strip-part ${partClass}" style="width:${partPct}%;" title="${shell.escapeHtml(part.name)}: ${this.formatBytes(part.sizeBytes)} (${escapeHtml(part.filesystem?.type || "unformatted")})">
                    ${shell.escapeHtml(partLabel)}
                  </div>
                `;
              }).join("")}
            </div>
          </div>
        ` : ""}

        <!-- Partition Detail Rows -->
        ${children.length > 0 ? `
          <div style="display:flex; flex-direction:column; gap:8px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:12px;">
            ${children.map(part => {
              const isPartSystem = (part.mountpoints || []).some(m => m === "/" || m === "/var" || m.startsWith("/boot")) || isPoolMember;
              const isMounted = (part.mountpoints || []).length > 0;

              return `
                <div style="display:flex; justify-content:space-between; align-items:center; font-size:var(--os-text-xs, 12px); padding:10px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm);">
                  <div>
                    <div style="display:flex; align-items:center; gap:8px;">
                      <strong>${shell.escapeHtml(part.name)}</strong>
                      <span style="color:var(--os-text-secondary, var(--bs-secondary-color));">· ${this.formatBytes(part.sizeBytes)} · <code>${shell.escapeHtml(part.filesystem?.type || "unformatted")}</code></span>
                      ${part.filesystem?.label ? `<span class="badge bg-secondary">${shell.escapeHtml(part.filesystem.label)}</span>` : ""}
                    </div>
                  </div>

                  <div style="display:flex; align-items:center; gap:8px;">
                    ${(part.mountpoints || []).map(m => `
                      <span class="badge ${m === "/" || m === "/var" ? "bg-primary" : "bg-secondary"}" style="font-size:var(--os-text-2xs);">
                        ${m === "/" ? "🔒 / (Root)" : m === "/var" ? "🔒 /var (Data Pool)" : shell.escapeHtml(m)}
                      </span>
                    `).join(" ")}
                    ${(part.mountpoints || []).length === 0 && isPoolMember ? `
                      <span class="badge bg-success" style="font-size:var(--os-text-2xs);">
                        🔒 ${shell.t("Storage Pool Member")}
                      </span>
                    ` : ""}

                    ${!isPartSystem && isRemovable ? `
                      <button type="button" class="settings-btn btn-part-mount-toggle" data-id="${escapeHtml(part.deviceId)}" data-action="${isMounted ? "unmount" : "mount"}" style="padding:3px 8px; font-size:var(--os-text-2xs); height:26px;">
                        ${isMounted ? shell.t("Unmount") : shell.t("Mount")}
                      </button>
                    ` : ""}
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        ` : ""}
      </div>
    `;
  }

  async bindEvents(shell, container) {
    container.querySelector("#btn-refresh-disks")?.addEventListener("click", async () => {
      await this.render(shell, container);
      await this.bindEvents(shell, container);
      shell.showStatus(shell.t("Disk inventory refreshed!"), "success");
    });

    // Attach Drive Modal
    container.querySelector("#btn-attach-drive-modal")?.addEventListener("click", () => {
      this.showAttachDriveModal(shell, container);
    });

    // Detach Pool Drive
    container.querySelectorAll(".btn-detach-pool-drive").forEach(btn => {
      btn.addEventListener("click", async () => {
        const deviceId = btn.dataset.id;
        const driveName = btn.dataset.name;
        const generation = this.inventory?.generation || 1;

        const confirmed = await window.AppMageDialog?.confirm?.(
          shell.t(`Are you sure you want to safely detach ${driveName} from the Storage Pool? Data will be evacuated before removal.`),
          { title: shell.t("Detach Expansion Drive"), okText: shell.t("Detach Drive") }
        );
        if (!confirmed) return;

        await shell.runPanelOperation({ button: btn, loadingText: shell.t("Evacuating & Detaching..."), successText: shell.t("Drive safely detached from storage pool") }, async () => {
          await shell.rpc("DiskRpc.btrfs", { action: "remove", deviceId, inventoryGeneration: generation, confirm: true }, { elevationToken: shell.elevationToken });
          setTimeout(() => this.render(shell, container).then(() => this.bindEvents(shell, container)), 1500);
        });
      });
    });

    // Plain Language Pool Operations (Balance, Scrub, Grow)
    container.querySelectorAll(".btn-pool-plain-action").forEach(btn => {
      btn.addEventListener("click", async () => {
        const action = btn.dataset.action;
        const generation = this.inventory?.generation || 1;

        const actionLabels = {
          balance: shell.t("Optimize Storage Distribution"),
          scrub: shell.t("Verify Data Integrity"),
          grow: shell.t("Expand Storage Boundary")
        };

        await shell.runPanelOperation({ button: btn, loadingText: shell.t("Running job..."), successText: shell.t(`${actionLabels[action] || action} started`) }, async () => {
          await shell.rpc("DiskRpc.btrfs", { action, inventoryGeneration: generation, confirm: true }, { elevationToken: shell.elevationToken });
        });
      });
    });

    // Removable Eject
    container.querySelectorAll(".btn-removable-action").forEach(btn => {
      btn.addEventListener("click", async () => {
        const deviceId = btn.dataset.id;
        const action = btn.dataset.action;
        const generation = this.inventory?.generation || 1;
        await shell.runPanelOperation({ button: btn, loadingText: shell.t("Ejecting..."), successText: shell.t("Device safely ejected") }, async () => {
          await shell.rpc("DiskRpc.removable", { deviceId, inventoryGeneration: generation, action }, { elevationToken: shell.elevationToken });
          setTimeout(() => this.render(shell, container).then(() => this.bindEvents(shell, container)), 1200);
        });
      });
    });

    // Partition Mount/Unmount
    container.querySelectorAll(".btn-part-mount-toggle").forEach(btn => {
      btn.addEventListener("click", async () => {
        const deviceId = btn.dataset.id;
        const action = btn.dataset.action;
        const generation = this.inventory?.generation || 1;
        await shell.runPanelOperation({ button: btn, loadingText: shell.t("Processing..."), successText: shell.t("Partition updated") }, async () => {
          await shell.rpc("DiskRpc.removable", { deviceId, inventoryGeneration: generation, action }, { elevationToken: shell.elevationToken });
          await this.render(shell, container);
          await this.bindEvents(shell, container);
        });
      });
    });

    // Format Modal
    container.querySelectorAll(".btn-format-disk").forEach(btn => {
      btn.addEventListener("click", () => {
        const deviceId = btn.dataset.id;
        const diskName = btn.dataset.name;
        this.showFormatModal(shell, deviceId, diskName, container);
      });
    });
  }

  showAttachDriveModal(shell, container) {
    document.querySelector(".disk-attach-modal")?.remove();
    const inv = this.inventory || {};
    const allDevices = inv.devices || [];
    const btrfsPools = inv.btrfs || [];
    const poolKernelNames = (btrfsPools[0]?.kernelDevices || []).map(kd => kd.kernelName);
    const poolDrives = allDevices.filter(d => poolKernelNames.includes(d.kernelName));
    const eligibleDrives = allDevices.filter(d => d.type === "disk" && !this.isSystemDevice(d, allDevices) && !poolDrives.includes(d));

    const generation = inv?.generation || 1;
    const modal = document.createElement("div");
    modal.className = "disk-attach-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:rgba(0,0,0,0.65); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(520px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-plus-circle-fill text-primary"></i> <span data-i18n="Attach Drive to Storage Pool">${this.t("Attach Drive to Storage Pool")}</span>
          </h3>
          <button type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <p style="margin:0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));" data-i18n="Select an available hard drive to merge into your main AppMageOS storage pool. All available space on the selected drive will seamlessly expand your storage capacity.">
          ${this.t("Select an available hard drive to merge into your main AppMageOS storage pool. All available space on the selected drive will seamlessly expand your storage capacity.")}
        </p>

        <div style="background:var(--os-surface-1, rgba(0,0,0,0.15)); padding:12px 14px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs, 12px); color:var(--bs-warning);">
          <i class="bi bi-exclamation-triangle-fill"></i> <span data-i18n="Warning: Attaching a drive will format it and erase existing files on that drive.">${this.t("Warning: Attaching a drive will format it and erase existing files on that drive.")}</span>
        </div>

        <form id="form-attach-drive" style="display:flex; flex-direction:column; gap:16px;">
          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Select Hard Drive">${this.t("Select Hard Drive")}</label>
            <select name="deviceId" class="settings-select" style="width:100%;" required>
              ${eligibleDrives.map(d => `
                <option value="${escapeHtml(d.deviceId)}">
                  ${shell.escapeHtml(d.model || d.name)} (${this.formatBytes(d.sizeBytes)}) - ${shell.escapeHtml(d.path)}
                </option>
              `).join("")}
            </select>
          </div>

          <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:14px;">
            <button type="button" class="settings-btn btn-close-modal" data-i18n="Cancel">${this.t("Cancel")}</button>
            <button type="submit" class="settings-btn settings-btn-primary" style="font-size:var(--os-text-sm, 13px);" data-i18n="Format & Attach">${this.t("Format & Attach")}</button>
          </div>
        </form>
      </div>
    `;

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));

    modal.querySelector("#form-attach-drive").addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(e.target);
      const selectedId = formData.get("deviceId");

      try {
        await shell.rpc("DiskRpc.btrfs", { action: "add", deviceId: selectedId, inventoryGeneration: generation, confirm: true }, { elevationToken: shell.elevationToken });
        modal.remove();
        shell.showStatus(this.t("Expansion drive attached successfully!"), "success");
        setTimeout(() => this.render(shell, container).then(() => this.bindEvents(shell, container)), 1500);
      } catch (err) {
        shell.showStatus(`${this.t("Failed to attach drive")}: ${err.message}`, "error");
      }
    });

    document.body.appendChild(modal);
  }

  showFormatModal(shell, deviceId, diskName, container) {
    document.querySelector(".disk-format-modal")?.remove();
    const generation = this.inventory?.generation || 1;
    const modal = document.createElement("div");
    modal.className = "disk-format-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:rgba(0,0,0,0.65); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(480px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--bs-danger);">
            <i class="bi bi-exclamation-triangle-fill"></i> <span data-i18n="Erase & Format Disk">${this.t("Erase & Format Disk")}</span>
          </h3>
          <button type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <p style="margin:0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
          <span data-i18n="Formatting will completely ERASE all data and partitions on">${this.t("Formatting will completely ERASE all data and partitions on")}</span> <strong>${shell.escapeHtml(diskName)}</strong>. <span data-i18n="This operation is irreversible.">${this.t("This operation is irreversible.")}</span>
        </p>

        <form id="form-format-disk" style="display:flex; flex-direction:column; gap:16px;">
          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Volume Label">${this.t("Volume Label")}</label>
            <input type="text" name="label" required placeholder="${this.t("StorageVolume")}" value="StorageVolume" class="settings-input" style="width:100%;">
          </div>

          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:6px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Filesystem Type">${this.t("Filesystem Type")}</label>
            <select name="filesystem" class="settings-select" style="width:100%;">
              <option value="btrfs" selected>${this.t("Btrfs (Recommended for AppMageOS)")}</option>
              <option value="ext4">${this.t("ext4 (Standard Linux)")}</option>
              <option value="exfat">${this.t("exFAT (Cross-Platform Windows/Mac/Linux)")}</option>
              <option value="vfat">${this.t("FAT32 (USB legacy)")}</option>
              <option value="ntfs">${this.t("NTFS (Windows compatible)")}</option>
            </select>
          </div>

          <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:14px;">
            <button type="button" class="settings-btn btn-close-modal" data-i18n="Cancel">${this.t("Cancel")}</button>
            <button type="submit" class="settings-btn text-danger settings-btn-primary" style="background:var(--bs-danger); border-color:var(--bs-danger); font-size:var(--os-text-sm, 13px);" data-i18n="Erase & Format">${this.t("Erase & Format")}</button>
          </div>
        </form>
      </div>
    `;

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));

    modal.querySelector("#form-format-disk").addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(e.target);
      const payload = {
        deviceId,
        inventoryGeneration: generation,
        filesystem: formData.get("filesystem"),
        label: formData.get("label"),
        erase: true
      };

      try {
        await shell.rpc("DiskRpc.format", payload, { elevationToken: shell.elevationToken });
        modal.remove();
        shell.showStatus(this.t("Format job started!"), "success");
        setTimeout(() => this.render(shell, container).then(() => this.bindEvents(shell, container)), 1500);
      } catch (err) {
        shell.showStatus(`${this.t("Failed to format disk")}: ${err.message}`, "error");
      }
    });

    document.body.appendChild(modal);
  }

  async save() { return { success: true }; }
}
