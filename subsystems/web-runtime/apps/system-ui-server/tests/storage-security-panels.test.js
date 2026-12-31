import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const settingsDir = path.join(appRoot, "..", "settings", "src", "client", "components", "panels");

test("Storage, Security, Firewall, and Disk panels export valid standalone contracts", async () => {
  const targetPanels = [
    { file: "OnlineAccountsPanel.js", id: "online-accounts", label: "Online Accounts", icon: "bi bi-person-badge-fill", position: 105, adminOnly: false },
    { file: "CloudDrivesPanel.js", id: "cloud-drives", label: "Cloud Drives", icon: "bi bi-cloud-check-fill", position: 132, adminOnly: false },
    { file: "SyncPanel.js", id: "sync", label: "File Sync", icon: "bi bi-arrow-repeat", position: 134, adminOnly: false },
    { file: "BackupPanel.js", id: "backup", label: "Backup & Restore", icon: "bi bi-shield-shaded", position: 136, adminOnly: false },
    { file: "StorageAnalyzerPanel.js", id: "storage-analyzer", label: "Storage & Space Analyzer", icon: "bi bi-pie-chart-fill", position: 137, adminOnly: false },
    { file: "DisksPanel.js", id: "disks", label: "Disks & Partitions", icon: "bi bi-device-hdd-fill", position: 138, adminOnly: true },
    { file: "FirewallPanel.js", id: "firewall", label: "Firewall", icon: "bi bi-shield-shaded", position: 125, adminOnly: true },
    { file: "SecurityPanel.js", id: "security", label: "Security & Antivirus", icon: "bi bi-shield-check", position: 140, adminOnly: true }
  ];

  for (const meta of targetPanels) {
    const fullPath = path.join(settingsDir, meta.file);
    assert.ok(fs.existsSync(fullPath), `${meta.file} must exist`);

    const module = await import(fullPath);
    const PanelClass = module.default;

    assert.ok(PanelClass, `${meta.file} must export default class`);
    assert.strictEqual(PanelClass.id, meta.id, `${meta.file} id mismatch`);
    assert.strictEqual(PanelClass.label, meta.label, `${meta.file} label mismatch`);
    assert.strictEqual(PanelClass.icon, meta.icon, `${meta.file} icon mismatch`);
    assert.strictEqual(PanelClass.position, meta.position, `${meta.file} position mismatch`);
    assert.strictEqual(PanelClass.adminOnly, meta.adminOnly, `${meta.file} adminOnly mismatch`);

    const instance = new PanelClass();
    assert.strictEqual(typeof instance.render, "function", `${meta.file} must implement render`);
    assert.strictEqual(typeof instance.save, "function", `${meta.file} must implement save`);
  }
});

test("Storage and Data panels use the typed backend and cover recovery operations",()=>{
  const read=name=>fs.readFileSync(path.join(settingsDir,name),"utf8");
  const sync=read("SyncPanel.js"),backup=read("BackupPanel.js"),drives=read("CloudDrivesPanel.js");
  for(const stale of ["createPathSync","listBackupPlans","listBackupSnapshots","setBackupPlanEnabled","removeBackupPlan","restoreSnapshot"]){
    assert.ok(!`${sync}\n${backup}`.includes(`StorageRpc.${stale}`),`stale ${stale} RPC must be removed`);
  }
  for(const operation of ["initializeBackup","runBackup","refreshBackupSnapshots","checkBackup","maintainBackup","stageBackupRestore","openBackupBrowser","closeBackupBrowser","setBackupEnabled","removeBackup"]){
    assert.ok(backup.includes(`\"${operation}\"`)||backup.includes(operation),`Backup UI must expose ${operation}`);
  }
  assert.match(sync,/ignoreRules/);assert.match(backup,/ignoreRules/);
  assert.match(drives,/setDriveAssignments/);assert.match(drives,/assignmentMode/);
  for(const [name,source] of [["Cloud Drives",drives],["Sync",sync],["Backup",backup]]){
    assert.match(source,/ensureElevated\(\)/,`${name} must request elevation for privileged scope`);
    assert.match(source,/needsElevation|isPrivileged/,`${name} must distinguish private and privileged scope`);
  }
  assert.match(drives,/Only me/);assert.match(drives,/Administrator required/);
  assert.match(sync,/Shared device folder/);
  assert.match(backup,/Machine configuration/);
  assert.match(sync,/Sync my whole home/);assert.match(sync,/defaultHomeIgnoreRules/);
  assert.match(backup,/Back up my whole home/);assert.doesNotMatch(backup,/Windows\/Wine data|windows-user-data/);assert.match(backup,/Android data/);
  assert.match(fs.readFileSync(path.join(appRoot,"src/client/components/OsResourcePicker.js"),"utf8"),/dataset\.visibleWhen/);
});

test("StorageAnalyzerPanel renders hero stacked bar, whole-pool scope analyzer, and cleanup tools", async () => {
  const { default: StorageAnalyzerPanel } = await import(path.join(settingsDir, "StorageAnalyzerPanel.js"));
  const panel = new StorageAnalyzerPanel();

  const mockShell = {
    t: (k, params = {}) => k.replace(/\{(\w+)\}/g, (whole, name) => params[name] ?? whole),
    escapeHtml: (s) => s,
    rpc: async (method) => {
      if (method === "DiskRpc.getStorageCategories") {
        return {
          totalBytes: 512 * 1024 * 1024 * 1024,
          freeBytes: 300 * 1024 * 1024 * 1024,
          usedBytes: 212 * 1024 * 1024 * 1024,
          categories: {
            system: 4.3 * 1024 * 1024 * 1024,
            apps: 25 * 1024 * 1024 * 1024,
            userFiles: 120 * 1024 * 1024 * 1024,
            subsystems: 40 * 1024 * 1024 * 1024,
            logs: 2.1 * 1024 * 1024 * 1024,
            caches: 12 * 1024 * 1024 * 1024
          },
          deviceCount: 2,
          userHome: "/home/alex"
        };
      }
      return null;
    }
  };

  const container = { innerHTML: "" };
  await panel.render(mockShell, container);

  assert.ok(container.innerHTML.includes("storage-bar-container"), "Must render stacked bar container");
  assert.ok(container.innerHTML.includes("storage-bar-seg system"), "Must render System category segment");
  assert.ok(container.innerHTML.includes("storage-bar-seg apps"), "Must render Apps category segment");
  assert.ok(container.innerHTML.includes("storage-bar-seg user"), "Must render User category segment");
  assert.ok(container.innerHTML.includes("storage-bar-seg logs"), "Must render Logs category segment");
  assert.ok(container.innerHTML.includes("2 drives in one pool"), "Must render pooled drive badge when deviceCount > 1");
  assert.ok(container.innerHTML.includes("Free Up Storage Space"), "Must render space cleanup tools section");
  assert.ok(container.innerHTML.includes("btn-clean-target"), "Must provide target cleanup buttons");
  assert.ok(container.innerHTML.includes("Whole Storage Pool"), "Must provide Whole Storage Pool scan option");
  assert.ok(container.innerHTML.includes("Interactive Space Analyzer"), "Must render space analyzer section");
});

test("DisksPanel filters out zram/loop, protects pool members and OS root, and provides plain-language expansion", async () => {
  const { default: DisksPanel } = await import(path.join(settingsDir, "DisksPanel.js"));
  const panel = new DisksPanel();

  const mockDevices = [
    {
      deviceId: "nvme-001",
      kernelName: "nvme0n1",
      name: "nvme0n1",
      type: "disk",
      sizeBytes: 512 * 1024 * 1024 * 1024,
      model: "Samsung SSD 980",
      transport: "nvme",
      removable: false,
      hotplug: false,
      mountpoints: []
    },
    {
      deviceId: "nvme-001p1",
      kernelName: "nvme0n1p1",
      name: "nvme0n1p1",
      parentKernelName: "nvme0n1",
      type: "part",
      sizeBytes: 512 * 1024 * 1024,
      filesystem: { type: "vfat", label: "EFI" },
      mountpoints: ["/boot/efi"]
    },
    {
      deviceId: "nvme-001p2",
      kernelName: "nvme0n1p2",
      name: "nvme0n1p2",
      parentKernelName: "nvme0n1",
      type: "part",
      sizeBytes: 3800 * 1024 * 1024,
      filesystem: { type: "erofs", label: "root" },
      mountpoints: ["/"]
    },
    {
      deviceId: "nvme-001p3",
      kernelName: "nvme0n1p3",
      name: "nvme0n1p3",
      parentKernelName: "nvme0n1",
      type: "part",
      sizeBytes: 500 * 1024 * 1024 * 1024,
      filesystem: { type: "btrfs", label: "appmage-var" },
      mountpoints: ["/var"]
    },
    {
      deviceId: "sdb-001",
      kernelName: "sdb",
      name: "sdb",
      type: "disk",
      sizeBytes: 1000 * 1024 * 1024 * 1024,
      model: "Crucial MX500",
      transport: "sata",
      removable: false,
      hotplug: false,
      mountpoints: []
    },
    {
      deviceId: "sdb-001p1",
      kernelName: "sdb1",
      name: "sdb1",
      parentKernelName: "sdb",
      type: "part",
      sizeBytes: 1000 * 1024 * 1024 * 1024,
      filesystem: { type: "btrfs", label: "pool-expansion" },
      mountpoints: []
    },
    {
      deviceId: "zram-001",
      kernelName: "zram0",
      name: "zram0",
      type: "disk",
      sizeBytes: 8 * 1024 * 1024 * 1024,
      mountpoints: ["[SWAP]"]
    },
    {
      deviceId: "loop-001",
      kernelName: "loop0",
      name: "loop0",
      type: "disk",
      sizeBytes: 2 * 1024 * 1024 * 1024,
      mountpoints: ["/usr/lib/sysext"]
    },
    {
      deviceId: "usb-001",
      kernelName: "sdc",
      name: "sdc",
      type: "disk",
      sizeBytes: 64 * 1024 * 1024 * 1024,
      model: "SanDisk Ultra",
      transport: "usb",
      removable: true,
      hotplug: true,
      mountpoints: []
    }
  ];

  const isNvmeSystem = panel.isSystemDevice(mockDevices[0], mockDevices);
  assert.strictEqual(isNvmeSystem, true, "Internal drive with / and /var child partitions must be recognized as system device");

  const isSdbSystem = panel.isSystemDevice(mockDevices[4], mockDevices);
  assert.strictEqual(isSdbSystem, false, "Secondary attached SSD is not the core boot system device");

  const mockShell = {
    t: (k) => k,
    escapeHtml: (s) => s,
    rpc: async (method) => {
      if (method === "DiskRpc.inventory") {
        return {
          devices: mockDevices,
          btrfs: [{ filesystemId: "pool-1", kernelDevices: [{ kernelName: "nvme0n1p3" }, { kernelName: "sdb1" }] }],
          filesystems: [{ path: "/var", totalBytes: 1500 * 1024 * 1024 * 1024, freeBytes: 1200 * 1024 * 1024 * 1024 }]
        };
      }
      return null;
    }
  };

  const container = { innerHTML: "" };
  await panel.render(mockShell, container);

  // Assert zram and loop devices are filtered out
  assert.ok(!container.innerHTML.includes("zram0"), "zram0 must be filtered out from physical disks list");
  assert.ok(!container.innerHTML.includes("loop0"), "loop0 must be filtered out from physical disks list");

  // Assert Storage Pool Expansion section renders both drives
  assert.ok(container.innerHTML.includes("Unified Storage Pool &amp; Hard Drive Expansion") || container.innerHTML.includes("Unified Storage Pool & Hard Drive Expansion"), "Must render storage pool section");
  assert.ok(container.innerHTML.includes("Optimize Distribution"), "Must provide plain-language Optimize Distribution");
  assert.ok(container.innerHTML.includes("Verify Data Integrity"), "Must provide plain-language Verify Data Integrity");

  // Assert pool member Crucial SSD has Pool / System Protected lock and cannot be formatted
  assert.ok(container.innerHTML.includes("Crucial MX500"), "Must render Crucial SSD");
  assert.ok(container.innerHTML.includes("Pool / System Protected"), "Pool member drive must show Pool / System Protected badge");

  // Assert non-pool USB drive has Format and Eject buttons
  assert.ok(container.innerHTML.includes("SanDisk Ultra"), "Must render external SanDisk USB drive");
  assert.ok(container.innerHTML.includes("btn-format-disk"), "External USB drive must have format button");
});

test("SecurityPanel status, scan dialog, and dynamic custom path", async () => {
  const { default: SecurityPanel } = await import(path.join(settingsDir, "SecurityPanel.js"));
  const panel = new SecurityPanel();

  const mockShell = {
    t: (k) => k,
    escapeHtml: (s) => s,
    rpc: async (method) => {
      if (method === "SecurityRpc.getStatus") {
        return { active: true, dbVersion: "Daily Updates", signatureCount: 8650000, lastUpdated: Date.now() };
      }
      if (method === "SecurityRpc.getIngressConfig") {
        return { enabled: true, downloads: true, removable: true, cloudSync: true, appCenter: true, backupRestores: true };
      }
      if (method === "FileManagerRpc.getUserDirectories") {
        return { home: "/home/alex", downloads: "/home/alex/Downloads" };
      }
      return [];
    }
  };

  const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  await panel.render(mockShell, container);

  assert.ok(!container.innerHTML.includes('id="sec-master-toggle-group"'), "no switch while nothing listens to it");
  assert.match(container.innerHTML, /id="sec-status-badge"[^>]*data-i18n="Ready"/u);
  assert.ok(container.innerHTML.includes("Scan System &amp; Files") || container.innerHTML.includes("Scan System & Files"), "Must render Scan System & Files card in body");
  assert.ok(!container.innerHTML.includes("ClamAV"), "Must avoid internal software name ClamAV in user UI");
});

test("FirewallPanel section ordering and workload isolation customize mode", async () => {
  const { default: FirewallPanel } = await import(path.join(settingsDir, "FirewallPanel.js"));
  const panel = new FirewallPanel();

  const mockShell = {
    t: (k) => k,
    escapeHtml: (s) => s,
    rpc: async () => ({ enabled: true, workloads: [], supernet: {}, customRules: [] })
  };

  const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  await panel.render(mockShell, container);

  const customPortIdx = container.innerHTML.indexOf("Custom Port Rules");
  const workloadIdx = container.innerHTML.indexOf("Workload Zone Isolation");

  assert.ok(customPortIdx !== -1, "Must contain Custom Port rules");
  assert.ok(workloadIdx !== -1, "Must contain Workload zone isolation");
  assert.ok(customPortIdx < workloadIdx, "Custom Port rules must come before Workload Zone Isolation");
  assert.ok(container.innerHTML.includes("Standard Workload Isolation Active"), "Default workload mode must show clean enabled summary");
  assert.ok(!container.innerHTML.includes("nftables"), "Must avoid low-level term nftables");
});

// appmage-mesh-network.md P4-AC12: 0.3rc1 ships without the gateway toggles (mesh.routes, PAR-4,
// lands in rc2). Nothing in the panel names the baseline VPN's wt0, and a save turns the gateway off
// in the policy shape FirewallRpc and Root1 still accept.
test("FirewallPanel has no gateway toggles or Supernet zone, and a save sends the gateway off (P4-AC12)", async () => {
  const { default: FirewallPanel } = await import(path.join(settingsDir, "FirewallPanel.js"));
  const src = fs.readFileSync(path.join(settingsDir, "FirewallPanel.js"), "utf8");
  assert.doesNotMatch(src, /wt0|fw-supernet-|100\.64\.0\.0\/10/, "no baseline VPN interface, toggles or peer range");

  const panel = new FirewallPanel();
  const shell = { t: (k) => k, escapeHtml: (s) => s,
    rpc: async () => ({ enabled: true, workloads: [], supernet: { shareLan: true, exitGateway: true }, customRules: [] }) };
  const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  await panel.render(shell, container);
  for (const gone of ["Supernet Mesh Routing Modes", "Share Local Network", "Internet Gateway", "Supernet Devices"]) {
    assert.ok(!container.innerHTML.includes(gone), `must not render "${gone}"`);
  }

  const calls = [];
  const active = (val) => ({ dataset: { val } });
  const panelEl = {
    querySelector: (sel) => sel.startsWith("#fw-master-toggle-group") ? active("true") : null,
    querySelectorAll: () => []
  };
  const prevDocument = globalThis.document;
  globalThis.document = { querySelector: (sel) => sel === '[data-testid="firewall-settings-panel"]' ? panelEl : null };
  try {
    await panel.save({ elevationToken: "T", t: (k) => k, rpc: async (m, p) => { calls.push([m, p]); return { ok: true }; } });
  } finally {
    globalThis.document = prevDocument;
  }
  const configure = calls.find(([m]) => m === "FirewallRpc.configure");
  assert.ok(configure, "save configures the firewall");
  const payload = configure[1];
  assert.deepEqual(payload.supernet, { shareLan: false, exitGateway: false, ingressInterface: null, egressInterface: null, peerSubnets: [], lanSubnets: [] });
  assert.ok(!JSON.stringify(payload).includes("wt0"), "no zone or route targets wt0");
  assert.ok(!payload.workloads.some((w) => w.zone === "supernet"), "no Supernet workload zone");
});

test("CloudSyncApplet and FileSidebar component files exist and export cleanly", async () => {
  const appletPath = path.join(appRoot, "../desktop-shell/src/client/components/applets/CloudSyncApplet.js");
  assert.ok(fs.existsSync(appletPath), "CloudSyncApplet.js must exist");

  const sidebarPath = path.join(appRoot, "..", "files", "src", "client", "components", "FileSidebar.js");
  assert.ok(fs.existsSync(sidebarPath), "FileSidebar.js must exist");
  const sidebarSrc = fs.readFileSync(sidebarPath, "utf8");
  assert.ok(sidebarSrc.includes("cloudDrives"), "FileSidebar must support cloudDrives");
  assert.ok(sidebarSrc.includes("removableMedia"), "FileSidebar must support removableMedia with eject");
});

test("TaskRunnerService serializes kind, files, file, and metadata for realtime sync events", async () => {
  const taskServicePath = path.join(appRoot, "src", "server", "services", "TaskRunnerService.js");
  const taskServiceSrc = fs.readFileSync(taskServicePath, "utf8");
  assert.ok(taskServiceSrc.includes("kind: this.kind"), "toJSON must serialize kind");
  assert.ok(taskServiceSrc.includes("files: this.files"), "toJSON must serialize files");
  assert.ok(taskServiceSrc.includes("file: this.file"), "toJSON must serialize file");
  assert.ok(taskServiceSrc.includes("metadata: this.metadata"), "toJSON must serialize metadata");
});

test("CloudSyncOverlay implements activate/deactivate lifecycle and dynamic time formatting", async () => {
  const overlayPath = path.join(appRoot, "../desktop-shell/src/client/components/overlays/CloudSyncOverlay.js");
  assert.ok(fs.existsSync(overlayPath), "CloudSyncOverlay.js must exist");
  const overlaySrc = fs.readFileSync(overlayPath, "utf8");
  assert.ok(overlaySrc.includes("activate("), "CloudSyncOverlay must implement activate");
  assert.ok(overlaySrc.includes("deactivate("), "CloudSyncOverlay must implement deactivate");
  assert.ok(overlaySrc.includes("setupSocketListeners("), "CloudSyncOverlay must implement setupSocketListeners");
  assert.ok(overlaySrc.includes("formatTime("), "CloudSyncOverlay must implement formatTime");
  assert.ok(overlaySrc.includes("formatSize("), "CloudSyncOverlay must implement formatSize");
});

test("Storage and Data editors use one bounded centered dialog and atomic sync creation", () => {
  const ui = fs.readFileSync(path.join(settingsDir, "StorageDataUi.js"), "utf8");
  const sync = fs.readFileSync(path.join(settingsDir, "SyncPanel.js"), "utf8");
  assert.match(ui, /component:"resource_picker",lane:"modal"/);
  assert.match(ui, /props:\{kind:"form"/);
  assert.doesNotMatch(ui, /showModal\(|createElement\("dialog"\)/);
  assert.match(sync, /StorageRpc\.createSyncPolicies/);
  assert.doesNotMatch(sync, /StorageRpc\.createSyncPolicy"/);
});

test("SecurityService scanTarget avoids blocking synchronous I/O and calculates smooth unbounded progress", () => {
  const secServiceSrc = fs.readFileSync(path.join(appRoot, "src", "server", "services", "SecurityService.js"), "utf8");
  assert.doesNotMatch(secServiceSrc, /readdirSync/, "SecurityService must not use blocking readdirSync");
  assert.doesNotMatch(secServiceSrc, /statSync/, "SecurityService must not use blocking statSync");
  assert.match(secServiceSrc, /Math\.max\(estimatedTotal,\s*scannedFiles\)/, "SecurityService must dynamically adjust total files to prevent overflow");
  assert.match(secServiceSrc, /lineBuffer/, "SecurityService must buffer streaming chunks to prevent miscounting file lines");
  assert.doesNotMatch(secServiceSrc, /depth\s*>\s*6\s*\|\|\s*count\s*>\s*5000/, "SecurityService must not artificially cap file counts at 5000 or depth 6");
});

test("TaskRunnerOverlay implements close button, dismiss handler, and keydown listeners", () => {
  const taskOverlaySrc = fs.readFileSync(path.join(appRoot, "../desktop-shell/src/client/components/overlays/TaskRunnerOverlay.js"), "utf8");
  assert.match(taskOverlaySrc, /ofm-tr-close-btn/, "TaskRunnerOverlay must render close button");
  assert.match(taskOverlaySrc, /dismiss\(\)\s*\{/, "TaskRunnerOverlay must implement dismiss()");
  assert.match(taskOverlaySrc, /readTransientTarget\?\.\(\)/, "dismiss must capture the exact popup identity");
  assert.match(taskOverlaySrc, /DesktopWindowRpc\.closeTransientSurface.*expected/, "dismiss must use the typed exact-target close path");
  assert.match(taskOverlaySrc, /e\.key\s*===\s*"Escape"/, "TaskRunnerOverlay must handle Escape key dismiss");
});

test("OsSystemOverlay initializes dismissible activeTransient on activateCachedComponent", () => {
  const sysOverlaySrc = fs.readFileSync(path.join(appRoot, "../desktop-shell/src/client/components/overlays/OsSystemOverlay.js"), "utf8");
  assert.match(sysOverlaySrc, /dismissOnEscape:\s*true/, "OsSystemOverlay must enable dismissOnEscape by default");
  assert.match(sysOverlaySrc, /dismissOnOutsideClick:\s*true/, "OsSystemOverlay must enable dismissOnOutsideClick by default");
  assert.match(sysOverlaySrc, /requestClose:\s*expectedTarget\s*=>\s*this\.closeActiveSurface\(expectedTarget\)/, "managed close must preserve expected target identity");
});

test("SecurityService cancelScan cleanly kills active process groups and cancels taskRunner", () => {
  const secServiceSrc = fs.readFileSync(path.join(appRoot, "src", "server", "services", "SecurityService.js"), "utf8");
  assert.match(secServiceSrc, /process\.kill\(-/, "SecurityService must kill process groups on cancel");
  assert.match(secServiceSrc, /targetTaskId\s*=\s*taskId\s*\|\|\s*currentTask\?\.id/, "SecurityService cancelScan must fall back to current active task ID");
  assert.match(secServiceSrc, /taskRunner\.cancelTask\(targetTaskId\)/, "SecurityService must cancel task in TaskRunnerService");
});

test("TaskRunnerOverlay dismiss invokes DesktopWindowRpc.closeTransientSurface", () => {
  const taskOverlaySrc = fs.readFileSync(path.join(appRoot, "../desktop-shell/src/client/components/overlays/TaskRunnerOverlay.js"), "utf8");
  assert.match(taskOverlaySrc, /DesktopWindowRpc\.closeTransientSurface/, "dismiss() must invoke DesktopWindowRpc.closeTransientSurface");
});

test("SecurityPanel offers the points of arrival only when getStatus reports an arrival scanner", async () => {
  const { default: SecurityPanel } = await import(path.join(settingsDir, "SecurityPanel.js"));
  const render = async (status) => {
    const panel = new SecurityPanel();
    const shell = { t: (k) => k, escapeHtml: (s) => s, rpc: async (m) => m === "SecurityRpc.getStatus" ? status
      : m === "SecurityRpc.getIngressConfig" ? { enabled: true, downloads: true, removable: true, cloudSync: true, appCenter: true, backupRestores: true }
      : m === "FileManagerRpc.getUserDirectories" ? { home: "/home/alex", downloads: "/home/alex/Downloads" } : [] };
    const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    await panel.render(shell, container);
    return container.innerHTML;
  };
  const off = await render({ active: true, realtimeActive: true, signatureCount: 1, lastUpdated: Date.now() });
  assert.doesNotMatch(off, /Ingress|external drives|USB|as they arrive/u, "a running scanner alone does not check arriving files");
  const on = await render({ active: true, arrivalScanning: true, signatureCount: 1, lastUpdated: Date.now() });
  assert.ok(on.includes("Automatic Ingress Protection Active") && on.includes("sec-ingress-mode-toggle") && on.includes("sec-master-toggle-group"));
});

test("SecurityPanel never shows Active with old or unknown signatures, and says when nothing updates them", async () => {
  const { default: SecurityPanel } = await import(path.join(settingsDir, "SecurityPanel.js"));
  const render = async (status) => {
    const shell = { t: (k) => k, escapeHtml: (s) => s, rpc: async (m) => m === "SecurityRpc.getStatus" ? status : m === "SecurityRpc.getIngressConfig" ? { enabled: true } : [] };
    const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    await new SecurityPanel().render(shell, container);
    return { badge: /id="sec-status-badge" class="badge (bg-\w+)[^>]*data-i18n="([^"]+)"/u.exec(container.innerHTML).slice(1), html: container.innerHTML };
  };
  const current = { active: true, signaturesOutdated: false, automaticSignatureUpdates: true, signatureCount: 1, lastUpdated: Date.now() };
  const fresh = await render(current);
  assert.deepEqual(fresh.badge, ["bg-success", "Ready"], "nothing checks arriving files, so it is not called active");
  assert.ok(!fresh.html.includes("sec-signature-note") && !fresh.html.includes("every 2 hours"));
  const old = await render({ ...current, signaturesOutdated: true });
  assert.deepEqual(old.badge, ["bg-warning", "Signatures out of date"]);
  assert.match(old.html, /more than a week old/u);
  const live = await render({ ...current, automaticSignatureUpdates: false });
  assert.match(live.html, /In the live session, signatures aren't updated by themselves/u);
  assert.match(live.html, /Automatic Updates<\/span>: <strong><span data-i18n="Off">/u);
  assert.notEqual((await render(null)).badge[0], "bg-success", "no answer is not protection");
});

test("SecurityService reports no arrival scanning while none is built", async () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/server/services/SecurityService.js"), "utf8");
  assert.match(src, /const arrivalScanning = await this\.arrivalScannerRunning\(\)/u);
  assert.match(src, /async arrivalScannerRunning\(\) \{ return false; \}/u);
  assert.match(src, /realtimeActive: false/u);
});


test("Box storage uses allocated blocks and shares its scan with the analyzer", async t => {
  const { default: DiskService } = await import("../src/server/services/DiskService.js");
  const service = Object.create(DiskService.prototype);
  const dir = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "box-disk-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "volumes", "box-home", "_data", "nested");
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "sparse");
  fs.writeFileSync(file, "contents");
  fs.truncateSync(file, 1024 ** 3);
  const merged = path.join(dir, "overlay", "layer", "merged");
  fs.mkdirSync(merged, { recursive: true });
  fs.writeFileSync(path.join(merged, "mounted"), Buffer.alloc(1024 ** 2, 1));
  const groups = { subsystems: [dir, dir + "/missing"], apps: [] };
  service.storageRoots = async () => ({ home, groups });
  // Pool totals come from the one storage model (SystemMetricsService.getStorage), not the inventory.
  let storage = { data: { path: "/var", totalBytes: 1024 ** 3, usedBytes: 1024 ** 3, availableBytes: 0 } };
  service.appServer = { getService: async name => name === "SystemMetricsService" ? { getStorage: async () => storage } : null };
  service.inventory = async () => ({ filesystems: [{ path: "/", totalBytes: 5 * 1024 ** 3, freeBytes: 5 * 1024 ** 3 }] });
  const result = await service.getStorageCategories();
  assert.equal(result.totalBytes, 1024 ** 3, "Settings › Storage measured the read-only root instead of /var");
  assert.equal(result.freeBytes, 0);
  assert.equal(result.usedBytes, result.totalBytes);
  assert.ok(result.categories.subsystems > 0 && result.categories.subsystems < 1024 ** 2);
  assert.equal(result.categories.apps, 0);
  fs.writeFileSync(path.join(home, "new"), Buffer.alloc(1024 ** 2, 2));
  const scan = await service.analyzeDirectory({ scope: "subsystems" });
  assert.equal(scan.totalSize, result.categories.subsystems);
  assert.deepEqual(scan.items.map(item => item.path), [dir]);
  service.storageScan.until = 0;
  assert.ok((await service.getStorageCategories()).categories.subsystems > scan.totalSize);
  storage = { data: null };
  await assert.rejects(service.getStorageCategories(), /inventory unavailable/);
});

test("runtime accounting covers both managed Podman roots for the session owner", async (t) => {
  const { default: DiskService } = await import("../src/server/services/DiskService.js");
  const service = Object.create(DiskService.prototype);
  const user = { uid: process.getuid(), home: "/home/box-test", username: "box-test" };
  Object.defineProperty(service, "appServer", { value: { getService: async () => ({ getCurrentUser: () => user }) } });
  // Locations come from the session environment the resolver wrote (user-home-persistence.md 1b):
  // app data in the home, Flatpak and Waydroid in the account's /var store.
  const saved = { data: process.env.XDG_DATA_HOME, store: process.env.APPMAGE_USER_STORE };
  const store = `/fake-store/${user.uid}`;
  process.env.XDG_DATA_HOME = "/home/box-test/.local/share";
  process.env.APPMAGE_USER_STORE = store;
  t.after(() => {
    if (saved.data === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved.data;
    if (saved.store === undefined) delete process.env.APPMAGE_USER_STORE; else process.env.APPMAGE_USER_STORE = saved.store;
  });
  const { groups } = await service.storageRoots();
  assert.ok(groups.subsystems.includes(`${store}/data/containers/storage`));
  assert.ok(groups.subsystems.includes(`${store}/data/waydroid`));
  assert.ok(groups.subsystems.includes("/var/lib/appmage/containers/box-test"));
  const data = "/home/box-test/.local/share";
  assert.deepEqual(groups.apps, [data + "/appmage/apps", data + "/appmage/app-data", "/var/lib/flatpak", store + "/data/flatpak"]);
  service.measureStorage = async () => new Map([[groups.apps[0], 5], [groups.apps[1], 7], ["/var/lib/appmage/app-content", 99]]);
  const scan = await service.analyzeDirectory({ scope: "apps" });
  assert.equal(scan.totalSize, 12);
  assert.deepEqual(scan.items.map(item => item.path), [groups.apps[1], groups.apps[0]]);
  user.uid++;
  await assert.rejects(service.storageRoots(), /Invalid storage owner/);
});

test("StorageAnalyzerPanel labels binary units and distinguishes tiny directories from empty ones", async () => {
  const { default: Panel } = await import(path.join(settingsDir, "StorageAnalyzerPanel.js"));
  const panel = new Panel();
  const list = { querySelectorAll: () => [] };
  panel.renderAnalysisResults({ t: k => k, escapeHtml: s => s }, { querySelector: () => list }, {
    targetPath: "/var/lib", totalSize: 5247148032,
    items: [0, 151552].map(sizeBytes => ({ name: "root", path: "/var/lib", isDirectory: true, sizeBytes }))
  });
  assert.match(list.innerHTML, /4\.89 GiB/);
  assert.match(list.innerHTML, />0%<\/span>/);
  assert.match(list.innerHTML, />&lt;1%<\/span>/);
});

test("backup offers only provider-supported private homes and scopes selection to the session", async () => {
  const { default: Panel } = await import(path.join(settingsDir, "BackupPanel.js"));
  const panel = new Panel();
  panel.me = 1001;
  panel.shell = { rpc: async method => {
    assert.equal(method, "MachinesComponentRpc.listBoxes");
    return [{ id: "a", profile: "wine", name: "work", homeBackup: true },
      { id: "b", profile: "android", name: "phone" }];
  }, t: k => k, escapeHtml: s => s };
  const choices = await panel.boxChoices();
  assert.match(panel.boxFields(choices), /work/);
  assert.doesNotMatch(panel.boxFields(choices), /phone/);
  assert.match(panel.boxFields(choices), /name="boxHome-a"/);
  // ResourcePicker collects checkboxes as a boolean per field name.
  const values = { "boxHome-a": true, "boxHome-b": true, customize: false };
  const data = { get: key => values[key] };
  assert.deepEqual(panel.selectedHomes(data, choices), []);
  values.customize = true;
  assert.deepEqual(panel.selectedHomes(data, choices), [{ classId: "box-home", assignedUid: 1001, boxId: "a" }]);
});

test("Box-only backup never adds hidden host folders, accounts or exclusions", async () => {
  const { default: Panel } = await import(path.join(settingsDir, "BackupPanel.js"));
  const panel = new Panel();
  panel.me = 1000;
  const choices = [{ id: "one" }, { id: "two" }];
  const form = { customize: true, boxesOnly: true, users: ["1001"], machineConfig: true,
    appmageState: true, sharedFolders: "shared", androidData: true, homeFolders: "Documents",
    ignoreRules: "*.tar", "boxHome-one": true };
  const select = () => panel.backupSelection({ get: key => form[key] }, choices, 1000);
  const home = { classId: "box-home", assignedUid: 1000, boxId: "one" };
  assert.deepEqual(select(), { sources: [home], ignoreRules: [] });
  form["boxHome-one"] = false;
  assert.throws(select, /Select at least one Box home/);
  form["boxHome-one"] = true;
  form.customize = false;
  assert.deepEqual(select().sources, [{classId:"user-home", assignedUid:1000}]);
  assert.ok(!select().ignoreRules.includes("*.tar"));
  form.customize = true;
  form.boxesOnly = false;
  assert.deepEqual(select().sources, [home, { classId:"user-home", assignedUid:1001, relativePath:"Documents" },
    { classId:"android-user-data", assignedUid:1001 }, { classId:"machine-config" },
    { classId:"appmage-state" }, { classId:"shared-data", relativePath:"shared" }]);
});

test("a later snapshot refresh does not hide an unscanned Box restore", async () => {
  const { default: Panel } = await import(path.join(settingsDir, "BackupPanel.js"));
  const panel = new Panel();
  const plan = {backupId:"plan",lastJobId:"refresh",sources:[{classId:"box-home"}]};
  const restore = {type:"storage.backup.restore-stage",id:"restore",status:"completed",systemJob:true,
    metadata:{backupId:"plan",boxHomes:[{}],securityState:"pending-scan"}};
  const calls = [];
  panel.shell = { t:key=>key, rpc:async (method,params) => {
    if (method === "StorageRpc.listBackups") return [plan];
    if (method === "TaskRunnerRpc.listTasks") {
      calls.push(params);
      return [{...restore,id:"other",metadata:{...restore.metadata,backupId:"other"}},restore];
    }
    return [];
  }};
  await panel.load();
  assert.deepEqual(calls,[{restoresOnly:true}]);
  assert.equal(panel.scanFor(plan).restore.id,"restore");
  assert.match(panel.scanField(plan),/data-action="scan"/);
  restore.metadata.securityState = "clean";
  assert.doesNotMatch(panel.scanField(plan),/data-action="scan"/);
});
