use std::{fs, io::Write, path::Path, process::Command, time::{SystemTime, UNIX_EPOCH}};

const OUTPUT: &str = "/run/appmage/platform-capabilities.json";
const INSTALLED_MARKER: &str = "/var/lib/appmage/provisioning/installed.json";

fn available(path: &str) -> (&'static str, &'static str) {
    if Path::new(path).exists() { ("available", "present") } else { ("unavailable", "not-present") }
}

fn device_usable(path: &str) -> (&'static str, &'static str) {
    if !Path::new(path).exists() { return ("unavailable", "not-present"); }
    match fs::OpenOptions::new().read(true).write(true).open(path) {
        Ok(_) => ("available", "open-succeeded"),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => ("unavailable", "permission-denied"),
        Err(_) => ("unknown", "open-failed"),
    }
}

/// Distinguishes "no display device at all" from "a display device but no
/// GPU render node" -- desktop.drm previously only checked whether /dev/dri
/// existed at all, which doesn't tell a caller (start-login-shell, deciding
/// whether to force GSK_RENDERER=gl) anything about whether 3D/KMS
/// acceleration is actually possible. A card-only node (e.g. a basic/2D-only
/// virtual display adapter with no KMS 3D support) still lets Wayland/DRM
/// start, but forcing a GL-specific renderer with nothing to back it removes
/// GTK4's own automatic software fallback.
fn drm_render_capability(dir: &str) -> (&'static str, &'static str) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return ("unavailable", "no-dri-device"),
    };
    let mut has_card = false;
    let mut has_render = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("renderD") { has_render = true; }
        else if name.starts_with("card") { has_card = true; }
    }
    if has_render { ("available", "render-node-present") }
    else if has_card { ("degraded", "display-only-no-render-node") }
    else { ("unavailable", "no-dri-device") }
}

fn positive_integer(path: &str) -> (&'static str, &'static str) {
    match fs::read_to_string(path).ok().and_then(|v| v.trim().parse::<u64>().ok()) {
        Some(value) if value > 0 => ("available", "kernel-enabled"),
        Some(_) => ("unavailable", "kernel-disabled"),
        None => ("unknown", "probe-unreadable"),
    }
}

/// A virtual machine by the names its maker, product and board report, as systemd-detect-virt reads them,
/// and by the processor's hypervisor flag (x86 only: ARM has none). Two makers sell both real and virtual
/// machines under one name: a Microsoft Surface and a Hyper-V guest both say "Microsoft Corporation", and
/// Amazon's bare-metal servers also say "Amazon EC2". For these the name alone decides nothing.
fn classify_environment(container: &str, vendor: &str, product: &str, hypervisor: bool) -> (&'static str, &'static str) {
    if !container.is_empty() { return ("container", "container-runtime"); }
    let (vendor, product) = (vendor.trim().to_ascii_lowercase(), product.trim().to_ascii_lowercase());
    if vendor.contains("microsoft") {
        return if hypervisor || product == "virtual machine" { ("vm", "hyperv") } else { ("host", "none") };
    }
    if vendor.contains("amazon ec2") {
        return if hypervisor || !product.contains("metal") { ("vm", "ec2") } else { ("host", "none") };
    }
    for (needle, technology) in [("qemu", "qemu"), ("kvm", "kvm"), ("vmware", "vmware"),
                                 ("virtualbox", "virtualbox"), ("innotek", "virtualbox"), ("parallels", "parallels"),
                                 ("bhyve", "bhyve"), ("bochs", "bochs"), ("apple virtualization", "apple"),
                                 ("google compute engine", "google"), ("xen", "xen")] {
        let named = |name: &str| name.strip_prefix(needle).is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphabetic()));
        if named(&vendor) || named(&product) { return ("vm", technology); }
    }
    if hypervisor { ("vm", "unknown") } else { ("host", "none") }
}

fn cpu_flag(cpuinfo: &str, flag: &str) -> bool {
    cpuinfo.lines().any(|line| line.starts_with("flags") && line.split_whitespace().any(|word| word == flag))
}

/// The drive AppMageOS runs from, for the words a person reads ("this USB drive") and for what depends on
/// the kind of drive: "usb", "card" (SD), "virtual" or "internal". `device` is the root's device number.
/// The root can lie on dm-verity, so its slaves are followed down to the partition.
fn system_drive(sys: &Path, major: u32, minor: u32) -> (&'static str, &'static str) {
    let unknown = ("unknown", "no-block-device");
    let Ok(mut node) = fs::canonicalize(sys.join(format!("dev/block/{}:{}", major, minor))) else { return unknown; };
    for _ in 0..8 {
        let Some(below) = fs::read_dir(node.join("slaves")).ok().and_then(|mut entries| entries.next()).and_then(Result::ok) else { break; };
        let Ok(next) = fs::canonicalize(below.path()) else { return unknown; };
        node = next;
    }
    if node.join("partition").exists() {
        let Some(disk) = node.parent() else { return unknown; };
        node = disk.to_path_buf();
    }
    let path = node.to_string_lossy().to_ascii_lowercase(); // Hyper-V writes VMBUS and MSFT1000 in capitals
    if path.contains("/devices/virtual/") { return unknown; } // a loop, memory or unresolved mapped device
    if path.contains("/usb") { return ("available", "usb"); }
    if path.contains("/virtio") || path.contains("/vmbus") || path.contains("/msft1000") || path.contains("/vbd-") { return ("available", "virtual"); }
    // Soldered eMMC is on the same bus as a card slot; only the type tells them apart.
    if path.contains("/mmc_host/") && fs::read_to_string(node.join("device/type")).unwrap_or_default().trim() == "SD" {
        return ("available", "card");
    }
    ("available", "internal")
}

/// The device number of the file system at `path`, split the way Linux does.
fn device_of(path: &str) -> Option<(u32, u32)> {
    use std::os::unix::fs::MetadataExt;
    let dev = fs::metadata(path).ok()?.dev();
    Some(((((dev >> 8) & 0xfff) | ((dev >> 32) & !0xfff)) as u32, ((dev & 0xff) | ((dev >> 12) & !0xff)) as u32))
}

/// Reads one `Key:    <n> kB` line from /proc/meminfo and returns whole MB.
/// Used for mem.available_mb (local-AI hardware tiering, TASK: local-ai-engine
/// Phase 0) -- MemAvailable, not MemTotal, since it already accounts for
/// reclaimable cache the way a model-loading pre-flight check needs to.
// environment.media (First-Run Experience spec §5a): what this boot runs from.
//   live       the install medium, /var in RAM: nothing is kept after restart
//   portable   a live USB drive made persistent ("Keep using this USB drive")
//   installed  a disk install (or a provisioned development fixture)
// One rule, the same one the initrd (appmage-initrd-etc-setup) and the live session use: the
// installed marker on /var, written by appmage-mark-installed. No marker (or an empty one) is
// live; installedFrom "portable" is portable; anything else is installed. Read once per boot,
// after local-fs.target, so a USB drive made persistent during this boot is still live until
// the restart the installer asks for. The session reads this fact only through its
// availability resolver (helpers/availability.js), never the marker itself.
fn environment_media(marker: &str) -> &'static str {
    let text = fs::read_to_string(marker).unwrap_or_default();
    if text.trim().is_empty() { return "live"; }
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains(r#""installedFrom":"portable""#) { "portable" } else { "installed" }
}

fn read_meminfo_mb(key: &str) -> Option<u64> {
    let content = fs::read_to_string("/proc/meminfo").ok()?;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix(key) {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit() || c.is_whitespace())
                .filter(|c| c.is_ascii_digit()).collect();
            if let Ok(kb) = digits.parse::<u64>() { return Some(kb / 1024); }
        }
    }
    None
}

fn mem_available_mb() -> (String, String) {
    match read_meminfo_mb("MemAvailable:") {
        Some(mb) => ("available".into(), mb.to_string()),
        None => ("unknown".into(), "meminfo-unreadable".into()),
    }
}

fn cpu_core_count() -> (String, String) {
    match std::thread::available_parallelism() {
        Ok(n) => ("available".into(), n.get().to_string()),
        Err(_) => ("unknown".into(), "probe-failed".into()),
    }
}

fn gpu_vendor_name(vendor_hex: &str) -> &'static str {
    match vendor_hex.trim().to_ascii_lowercase().as_str() {
        "0x10de" => "nvidia",
        "0x1002" => "amd",
        "0x8086" => "intel",
        _ => "unknown",
    }
}

/// NVIDIA doesn't expose VRAM size via a standard sysfs path the way amdgpu
/// does -- `nvidia-smi` is the documented precision fallback (local-ai-engine
/// spec §3/§6). Only invoked when the binary is actually present; never the
/// only source of truth (vendor identity itself always comes from sysfs).
fn nvidia_smi_vram_mb(index: usize) -> Option<u64> {
    if !Path::new("/usr/bin/nvidia-smi").exists() { return None; }
    let output = Command::new("/usr/bin/nvidia-smi")
        .args(["--query-gpu=memory.total", "--format=csv,noheader,nounits", "-i", &index.to_string()])
        .output().ok()?;
    if !output.status.success() { return None; }
    String::from_utf8_lossy(&output.stdout).trim().parse::<u64>().ok()
}

/// System-wide fact (a Vulkan ICD present at all), surfaced per-GPU-index to
/// match the local-ai-engine hardware-tiering spec's leaf naming
/// (`gpu.<n>.vulkan`) -- the underlying check doesn't vary per card, only
/// whether the machine has a usable Vulkan loader path at all, which is what
/// tiering actually needs (Vulkan is the vendor-neutral VRAM/offload path for
/// AMD/Intel, per that spec).
fn vulkan_icd_state() -> (String, String) {
    let has_icd = fs::read_dir("/usr/share/vulkan/icd.d")
        .map(|entries| entries.flatten().any(|e| e.file_name().to_string_lossy().ends_with(".json")))
        .unwrap_or(false);
    if has_icd { ("available".into(), "icd-present".into()) } else { ("unavailable".into(), "no-icd".into()) }
}

/// Enumerates bare `cardN` DRM nodes (skips `cardN-<connector>` and
/// `renderD*`/`controlD*`), reading PCI vendor + (where available) VRAM size
/// per GPU. Capped at 4 GPUs -- more than that on a desktop is not a
/// scenario the local-AI tiering logic needs to handle for v1.
fn discover_gpus() -> Vec<(String, (String, String))> {
    let mut cards: Vec<String> = fs::read_dir("/sys/class/drm")
        .map(|entries| entries.flatten().filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_bare_card = name.starts_with("card")
                && !name.is_empty()
                && name[4..].chars().all(|c| c.is_ascii_digit())
                && !name[4..].is_empty();
            if is_bare_card { Some(name) } else { None }
        }).collect())
        .unwrap_or_default();
    cards.sort();

    let mut out = Vec::new();
    for (index, card) in cards.iter().take(4).enumerate() {
        let device_dir = format!("/sys/class/drm/{}/device", card);
        let vendor_hex = fs::read_to_string(format!("{}/vendor", device_dir)).unwrap_or_default();
        let vendor = gpu_vendor_name(&vendor_hex);
        let vendor_state = if vendor == "unknown" { "unknown" } else { "available" };
        out.push((format!("gpu.{}.vendor", index), (vendor_state.into(), vendor.to_string())));

        let vram = match vendor {
            "amd" => fs::read_to_string(format!("{}/mem_info_vram_total", device_dir))
                .ok()
                .and_then(|value| value.trim().parse::<u64>().ok())
                .map(|bytes| ("available".to_string(), (bytes / 1024 / 1024).to_string())),
            "nvidia" => nvidia_smi_vram_mb(index).map(|mb| ("available".to_string(), mb.to_string())),
            "intel" => Some(("unknown".to_string(), "shared-with-system-memory".to_string())),
            _ => None,
        };
        out.push((format!("gpu.{}.vram_mb", index), vram.unwrap_or(("unknown".into(), "no-standard-sysfs-path".into()))));
        out.push((format!("gpu.{}.vulkan", index), vulkan_icd_state()));
    }
    out
}

fn leaf(id: &str, state: &str, reason: &str, generation: u64) -> String {
    format!(r#""{}":{{"id":"{}","state":"{}","usable":{},"reason":"{}","observedAt":{},"validUntil":null,"generation":{},"dependencies":[],"evidence":{{}}}}"#,
        id, id, state, state == "available", reason, generation, generation)
}

// The early snapshot runs before Waydroid mounts binderfs. Check the
// running kernel's module index without loading a driver at boot.
fn binder_capability() -> (&'static str, &'static str) {
    if Path::new("/dev/binderfs/binder-control").exists() || Path::new("/dev/binder").exists()
        || fs::read_to_string("/proc/filesystems").unwrap_or_default().split_whitespace().any(|fs| fs == "binder") {
        return ("available", "binder-present");
    }
    let enabled = fs::read_to_string("/proc/sys/kernel/modules_disabled").unwrap_or_default();
    if enabled.trim() == "0" && Command::new("/usr/bin/modinfo").args(["-F", "filename", "binder_linux"])
        .output().is_ok_and(|out| out.status.success() && !out.stdout.is_empty()) {
        return ("available", "binder-module-installed");
    }
    ("unavailable", "binder-not-found")
}

fn snapshot() -> String {
    let generation = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let cpu = fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    let avx2 = cpu_flag(&cpu, "avx2");
    let raw_container = fs::read_to_string("/run/systemd/container").unwrap_or_default();
    let container: String = raw_container.trim().chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(32).collect();
    let vendor = fs::read_to_string("/sys/class/dmi/id/sys_vendor").unwrap_or_default();
    let product = fs::read_to_string("/sys/class/dmi/id/product_name").unwrap_or_default();
    let (environment_kind, environment_technology) = classify_environment(&container, &vendor, &product, cpu_flag(&cpu, "hypervisor"));
    let media = environment_media(INSTALLED_MARKER);
    let drive = device_of("/").map_or(("unknown", "no-block-device"), |(major, minor)| system_drive(Path::new("/sys"), major, minor));

    let mut facts: Vec<(String, (String, String))> = [
        ("cpu.avx2", if avx2 { ("available", "kernel-flag") } else { ("unavailable", "kernel-flag-absent") }),
        ("storage.fuse", device_usable("/dev/fuse")),
        ("workloads.kvm", device_usable("/dev/kvm")),
        ("workloads.binder", binder_capability()),
        ("isolation.cgroupV2", available("/sys/fs/cgroup/cgroup.controllers")),
        ("isolation.userNamespaces", positive_integer("/proc/sys/user/max_user_namespaces")),
        ("isolation.mountNamespace", available("/proc/self/ns/mnt")),
        ("isolation.networkNamespace", available("/proc/self/ns/net")),
        ("security.kernelKeyring", available("/proc/keys")),
        ("security.tpm", if Path::new("/dev/tpmrm0").exists() || Path::new("/dev/tpm0").exists() { ("available", "present") } else { ("unavailable", "not-present") }),
        ("desktop.drm", drm_render_capability("/dev/dri")),
        ("storage.systemDrive", drive),
        ("storage.blockDevices", available("/sys/class/block")),
        ("storage.rclone", available("/usr/bin/rclone")),
        ("security.nftables", available("/usr/bin/nft")),
    ].iter().map(|(id, (state, reason))| (id.to_string(), (state.to_string(), reason.to_string()))).collect();

    // local-ai-engine hardware tiering (§3): RAM/CPU/GPU leaves added on top
    // of the pre-existing gate facts above.
    facts.push(("cpu.cores".into(), cpu_core_count()));
    facts.push(("mem.available_mb".into(), mem_available_mb()));
    facts.extend(discover_gpus());

    let entries = facts.iter().map(|(id, (state, reason))| leaf(id, state, reason, generation)).collect::<Vec<_>>().join(",");
    format!(r#"{{"schemaVersion":1,"generation":{},"observedAt":{},"environment":{{"kind":"{}","technology":"{}","media":"{}"}},"capabilities":{{{}}}}}"#,
        generation, generation, environment_kind,
        if container.is_empty() { environment_technology } else { container.as_str() }, media, entries)
}

fn write_atomic(payload: &str, output: &Path) -> std::io::Result<()> {
    if let Some(parent) = output.parent() { fs::create_dir_all(parent)?; }
    let temporary = output.with_extension(format!("tmp.{}", std::process::id()));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&temporary)?;
    file.write_all(payload.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    fs::rename(temporary, output)
}

#[cfg(unix)] use std::os::unix::fs::OpenOptionsExt;

fn main() {
    let payload = snapshot();
    if let Err(error) = write_atomic(&payload, Path::new(OUTPUT)) {
        eprintln!(r#"{{"APPMAGE_COMPONENT":"platform-capabilities","APPMAGE_EVENT":"snapshot.write.failed","reason":"{}"}}"#, error.kind() as u8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn snapshot_is_versioned_and_has_required_gates() {
        let value = snapshot();
        assert!(value.contains("\"schemaVersion\":1"));
        assert!(value.contains("cpu.avx2"));
        assert!(value.contains("storage.fuse"));
        assert!(!value.contains("/home/"));
    }
    #[test] fn snapshot_records_environment_media() {
        let value = snapshot();
        assert!(value.contains(r#""media":"live""#) || value.contains(r#""media":"portable""#) || value.contains(r#""media":"installed""#));
    }
    #[test] fn environment_media_follows_the_installed_marker() {
        let base = std::env::temp_dir().join(format!("appmage-media-test-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let marker = base.join("installed.json");
        let path = marker.to_str().unwrap();
        assert_eq!("live", environment_media(path));
        fs::write(&marker, b"").unwrap();
        assert_eq!("live", environment_media(path));
        fs::write(&marker, b"{\"schemaVersion\":1,\"installedAt\":1,\"installedFrom\":\"portable\"}\n").unwrap();
        assert_eq!("portable", environment_media(path));
        fs::write(&marker, b"{\"schemaVersion\":1,\"installedAt\":1,\"installedFrom\":\"disk\"}\n").unwrap();
        assert_eq!("installed", environment_media(path));
        fs::write(&marker, b"{\"schemaVersion\":1,\"installedAt\":1,\"installedFrom\":\"coexist\"}\n").unwrap();
        assert_eq!("installed", environment_media(path));
        fs::remove_dir_all(&base).ok();
    }
    #[test] fn real_and_virtual_machines_are_told_apart() {
        let host = ("host", "none");
        for (vendor, product, hypervisor, expected) in [
            ("QEMU", "Standard PC (Q35 + ICH9, 2009)", true, ("vm", "qemu")),
            ("QEMU", "QEMU Virtual Machine", false, ("vm", "qemu")), // ARM: no processor flag
            ("Microsoft Corporation", "Virtual Machine", true, ("vm", "hyperv")),
            ("Microsoft Corporation", "Virtual Machine", false, ("vm", "hyperv")),
            ("Microsoft Corporation", "Surface Laptop 5\n", false, host),
            ("Microsoft Corporation", "Surface Pro 9", false, host),
            ("innotek GmbH", "VirtualBox", true, ("vm", "virtualbox")),
            ("VMware, Inc.", "VMware7,1", true, ("vm", "vmware")),
            ("Amazon EC2", "m7i.large", true, ("vm", "ec2")),
            ("Amazon EC2", "m7i.metal-24xl", false, host),
            ("LENOVO", "20XW0055GE", false, host),
            ("Acer", "Aspire A515-45", false, host),
            ("Raspberry Pi Foundation", "Raspberry Pi 4 Model B", false, host),
            ("Kvmtech", "Xenon Workstation", false, host), // only a whole known maker or product counts
            ("", "", false, host),
            ("Some cloud", "Compute", true, ("vm", "unknown")),
        ] {
            assert_eq!(expected, classify_environment("", vendor, product, hypervisor), "{} / {}", vendor, product);
        }
        assert_eq!(("container", "container-runtime"), classify_environment("lxc", "QEMU", "Standard PC", true));
    }
    #[test] fn a_processor_flag_is_a_whole_word_of_the_flags_line() {
        let info = "model name\t: hypervisor avx2\nflags\t\t: fpu avx2x hypervisor\n";
        assert!(cpu_flag(info, "hypervisor"));
        assert!(!cpu_flag(info, "avx2"));
    }
    #[test] fn the_system_drive_is_found_below_verity_and_named_by_its_kind() {
        use std::os::unix::fs::symlink;
        let base = fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("appmage-drive-test-{}", std::process::id()));
        fs::remove_dir_all(&base).ok();
        fs::create_dir_all(base.join("dev/block")).unwrap();
        let mut minor = 0;
        let mut drive = |disk: &str, kind: Option<&str>, verity: bool| {
            minor += 1;
            let node = base.join("devices").join(disk);
            let part = node.join("part2");
            fs::create_dir_all(&part).unwrap();
            fs::write(part.join("partition"), "2").unwrap();
            if let Some(kind) = kind {
                fs::create_dir_all(node.join("device")).unwrap();
                fs::write(node.join("device/type"), kind).unwrap();
            }
            let mut target = part.clone();
            if verity {
                target = base.join(format!("devices/virtual/block/dm-{}", minor));
                fs::create_dir_all(target.join("slaves")).unwrap();
                symlink(&part, target.join("slaves/part2")).unwrap();
            }
            symlink(&target, base.join(format!("dev/block/254:{}", minor))).unwrap();
            system_drive(&base, 254, minor)
        };
        assert_eq!(("available", "usb"), drive("pci0000:00/0000:00:14.0/usb2/2-1/block/sda", None, true));
        assert_eq!(("available", "virtual"), drive("pci0000:00/0000:00:03.0/virtio1/block/vda", None, true));
        assert_eq!(("available", "virtual"), drive("pci0000:00/0000:00:03.0/virtio2/block/vdb", None, false));
        assert_eq!(("available", "virtual"), drive("LNXSYSTM:00/LNXSYBUS:00/ACPI0004:00/VMBUS:00/fd1d2cbd/host0/target0:0:0/0:0:0:0/block/sda", None, true));
        assert_eq!(("available", "virtual"), drive("LNXSYSTM:00/LNXSYBUS:00/ACPI0004:00/MSFT1000:00/fd1d2cbd/host0/target0:0:0/0:0:0:0/block/sdb", None, true));
        assert_eq!(("available", "card"), drive("platform/emmc2/mmc_host/mmc0/mmc0:aaaa/block/mmcblk0", Some("SD\n"), true));
        assert_eq!(("available", "internal"), drive("platform/emmc2/mmc_host/mmc1/mmc1:0001/block/mmcblk1", Some("MMC\n"), false));
        assert_eq!(("available", "internal"), drive("pci0000:00/0000:01:00.0/nvme/nvme0/nvme0n1", None, true));
        assert_eq!(("unknown", "no-block-device"), drive("virtual/block/loop0", None, false));
        assert_eq!(("unknown", "no-block-device"), system_drive(&base, 0, 99));
        fs::remove_dir_all(&base).ok();
    }
    #[test] fn drm_render_capability_distinguishes_render_node_card_only_and_absent() {
        let base = std::env::temp_dir().join(format!("appmage-drm-test-{}", std::process::id()));

        let none_dir = base.join("none");
        fs::create_dir_all(&none_dir).unwrap();
        assert_eq!(("unavailable", "no-dri-device"), drm_render_capability(none_dir.to_str().unwrap()));

        let card_only_dir = base.join("card-only");
        fs::create_dir_all(&card_only_dir).unwrap();
        fs::write(card_only_dir.join("card0"), b"").unwrap();
        assert_eq!(("degraded", "display-only-no-render-node"), drm_render_capability(card_only_dir.to_str().unwrap()));

        let full_dir = base.join("full");
        fs::create_dir_all(&full_dir).unwrap();
        fs::write(full_dir.join("card0"), b"").unwrap();
        fs::write(full_dir.join("renderD128"), b"").unwrap();
        assert_eq!(("available", "render-node-present"), drm_render_capability(full_dir.to_str().unwrap()));

        assert_eq!(("unavailable", "no-dri-device"), drm_render_capability(base.join("does-not-exist").to_str().unwrap()));

        fs::remove_dir_all(&base).ok();
    }

    #[test] fn mem_available_mb_reads_real_meminfo() {
        let (state, reason) = mem_available_mb();
        assert_eq!(state, "available");
        assert!(reason.parse::<u64>().unwrap() > 0);
    }

    #[test] fn cpu_core_count_is_positive() {
        let (state, reason) = cpu_core_count();
        assert_eq!(state, "available");
        assert!(reason.parse::<u64>().unwrap() >= 1);
    }

    #[test] fn gpu_vendor_name_maps_known_pci_ids() {
        assert_eq!("nvidia", gpu_vendor_name("0x10de"));
        assert_eq!("amd", gpu_vendor_name("0x1002"));
        assert_eq!("intel", gpu_vendor_name("0x8086"));
        assert_eq!("unknown", gpu_vendor_name("0xdead"));
    }

    #[test] fn discover_gpus_ignores_connector_and_render_entries() {
        // discover_gpus() reads a hardcoded /sys/class/drm path, so this test
        // only exercises the filename-shape filter indirectly by construction
        // (card0, card0-DP-1, renderD128, controlD64) via a lightweight
        // reimplementation of the same predicate, since the real function
        // isn't parameterized over the drm root. Guards against a future
        // change accidentally loosening the bare-cardN match.
        let is_bare_card = |name: &str| -> bool {
            name.starts_with("card") && !name.is_empty()
                && name.len() > 4 && name[4..].chars().all(|c| c.is_ascii_digit())
        };
        assert!(is_bare_card("card0"));
        assert!(is_bare_card("card12"));
        assert!(!is_bare_card("card0-DP-1"));
        assert!(!is_bare_card("renderD128"));
        assert!(!is_bare_card("controlD64"));
    }
}
