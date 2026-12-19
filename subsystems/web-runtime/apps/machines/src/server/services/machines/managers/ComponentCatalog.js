/**
 * ComponentCatalog — Built-in V1 Component Presets & OS Variant Definitions
 * Single source of truth for both System Container and Virtual Machine presets.
 */

export const COMPONENT_CATALOG = [
  // ---------------------------------------------------------------------------
  // 1. AppMageOS
  // ---------------------------------------------------------------------------
  {
    id: "appmageos",
    name: "AppMageOS",
    description: "Web-native, immutable AI-first Linux desktop with Wayfire and WebKitGTK",
    category: "Operating Systems",
    icon: "bi-hdd-network",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "appmage-artifact",
          reference: "appmageos-dev",
          alias: "appmageos-dev",
          vm: true
        },
        hardware: {
          cpu: { cores: 4, allowOvercommit: true },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 21474836480, sizeString: "20GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 2. Ubuntu 24.04 LTS (Noble Numbat)
  // ---------------------------------------------------------------------------
  {
    id: "ubuntu",
    name: "Ubuntu 24.04 LTS",
    description: "Canonical enterprise Linux LTS release (Noble Numbat)",
    category: "Operating Systems",
    icon: "bi-ubuntu",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "ubuntu/24.04",
          alias: "ubuntu/24.04",
          vm: true
        },
        hardware: {
          cpu: { cores: 4 },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 26843545600, sizeString: "25GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      },
      "virtual-machine-console": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "ubuntu/24.04/cloud",
          alias: "ubuntu/24.04/cloud",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "24.04 LTS (Noble)",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "ubuntu/24.04",
          alias: "ubuntu/24.04",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 3. Debian 12 (Bookworm)
  // ---------------------------------------------------------------------------
  {
    id: "debian",
    name: "Debian 12 (Bookworm)",
    description: "Stable, rock-solid upstream Debian Linux baseline",
    category: "Operating Systems",
    icon: "bi-terminal",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "debian/12",
          alias: "debian/12",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 21474836480, sizeString: "20GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      },
      "virtual-machine-console": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "debian/12/cloud",
          alias: "debian/12/cloud",
          vm: true
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "12 (Bookworm)",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "debian/12",
          alias: "debian/12",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 4. Fedora 40
  // ---------------------------------------------------------------------------
  {
    id: "fedora",
    name: "Fedora 40",
    description: "Leading-edge RPM development and workstation environment",
    category: "Operating Systems",
    icon: "bi-record-circle",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "fedora/40",
          alias: "fedora/40",
          vm: true
        },
        hardware: {
          cpu: { cores: 4 },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 26843545600, sizeString: "25GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      },
      "virtual-machine-console": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "fedora/40/cloud",
          alias: "fedora/40/cloud",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "40 Cloud",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "fedora/40",
          alias: "fedora/40",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 5. Arch Linux
  // ---------------------------------------------------------------------------
  {
    id: "archlinux",
    name: "Arch Linux",
    description: "Rolling-release, lightweight bleeding-edge Pacman distribution",
    category: "Operating Systems",
    icon: "bi-triangle",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "archlinux",
          alias: "archlinux",
          vm: true
        },
        hardware: {
          cpu: { cores: 4 },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 26843545600, sizeString: "25GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      },
      "virtual-machine-console": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "archlinux/cloud",
          alias: "archlinux/cloud",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "Rolling",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "archlinux",
          alias: "archlinux",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 6. Alpine Linux 3.24
  // ---------------------------------------------------------------------------
  {
    id: "alpine",
    name: "Alpine Linux 3.24",
    description: "Ultra-lightweight security-oriented musl/busybox environment",
    category: "Operating Systems",
    icon: "bi-box",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "alpine/3.24",
          alias: "alpine/3.24",
          vm: true
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 536870912, sizeString: "512MiB" },
          disk: { sizeBytes: 5368709120, sizeString: "5GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "3.24 (musl)",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "alpine/3.24",
          alias: "alpine/3.24",
          vm: false
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 536870912, sizeString: "512MiB" },
          disk: { sizeBytes: 5368709120, sizeString: "5GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 7. openSUSE Tumbleweed
  // ---------------------------------------------------------------------------
  {
    id: "opensuse",
    name: "openSUSE Tumbleweed",
    description: "Rolling-release openSUSE distribution with Zypper and YaST",
    category: "Operating Systems",
    icon: "bi-gem",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "GUI Desktop",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "opensuse/tumbleweed",
          alias: "opensuse/tumbleweed",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 4294967296, sizeString: "4GiB" },
          disk: { sizeBytes: 21474836480, sizeString: "20GiB", pool: "default" },
          gpu: { type: "virgl" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "Tumbleweed",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "opensuse/tumbleweed",
          alias: "opensuse/tumbleweed",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 8. Rocky Linux 9
  // ---------------------------------------------------------------------------
  {
    id: "rockylinux",
    name: "Rocky Linux 9",
    description: "100% bug-for-bug compatible enterprise RHEL production baseline",
    category: "Operating Systems",
    icon: "bi-shield-check",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "rockylinux/9",
          alias: "rockylinux/9",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "9 (Enterprise)",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "rockylinux/9",
          alias: "rockylinux/9",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 9. AlmaLinux 9
  // ---------------------------------------------------------------------------
  {
    id: "almalinux",
    name: "AlmaLinux 9",
    description: "Community-owned enterprise Linux compatible with RHEL",
    category: "Operating Systems",
    icon: "bi-shield-shaded",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "console",
        badge: "Headless Server",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "almalinux/9",
          alias: "almalinux/9",
          vm: true
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" },
          gpu: { type: "none" }
        }
      },
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "9 (Enterprise)",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "almalinux/9",
          alias: "almalinux/9",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 10. Kali Linux
  // ---------------------------------------------------------------------------
  {
    id: "kali",
    name: "Kali Linux",
    description: "Industry standard information security and penetration testing toolkit",
    category: "Operating Systems",
    icon: "bi-bug",
    variants: {
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "Rolling",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "kali",
          alias: "kali",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 21474836480, sizeString: "20GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 11. Gentoo Linux
  // ---------------------------------------------------------------------------
  {
    id: "gentoo",
    name: "Gentoo Linux",
    description: "Source-based Linux distribution using the Portage package manager",
    category: "Operating Systems",
    icon: "bi-cpu",
    variants: {
      "system-container": {
        provider: "incus",
        runtimeType: "incus-container",
        profile: "container",
        badge: "System Container",
        release: "Stage3",
        source: {
          type: "incus-remote",
          remote: "images",
          reference: "gentoo",
          alias: "gentoo",
          vm: false
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 2147483648, sizeString: "2GiB" },
          disk: { sizeBytes: 16106127360, sizeString: "15GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 12. Windows 11 (Installer ISO Template)
  // ---------------------------------------------------------------------------
  {
    id: "windows",
    name: "Windows 11",
    description: "Microsoft Windows 11 with UEFI SecureBoot and vTPM 2.0 emulation",
    category: "Operating Systems",
    icon: "bi-windows",
    variants: {
      "virtual-machine": {
        provider: "incus",
        runtimeType: "incus-vm",
        profile: "gui",
        badge: "Installer ISO",
        requiresIso: true,
        source: {
          type: "iso",
          reference: "custom-iso",
          alias: "windows-11",
          vm: true
        },
        hardware: {
          cpu: { cores: 4 },
          memory: { sizeBytes: 8589934592, sizeString: "8GiB" },
          disk: { sizeBytes: 68719476736, sizeString: "64GiB", pool: "default" },
          gpu: { type: "virgl" }
        },
        security: {
          secureboot: true,
          tpm: true
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 13. PostgreSQL 16 (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "postgres",
    name: "PostgreSQL 16",
    description: "Reliable, open-source object-relational database system",
    category: "Application Containers",
    icon: "bi-database",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/postgres:16-alpine",
          alias: "postgres:16-alpine"
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 14. Redis 7 (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "redis",
    name: "Redis 7",
    description: "High-performance in-memory key-value data store & cache",
    category: "Application Containers",
    icon: "bi-lightning-charge",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/redis:7-alpine",
          alias: "redis:7-alpine"
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 536870912, sizeString: "512MiB" },
          disk: { sizeBytes: 5368709120, sizeString: "5GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 15. Nginx Web Server (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "nginx",
    name: "Nginx Web Server",
    description: "Fast HTTP server, reverse proxy, and edge gateway",
    category: "Application Containers",
    icon: "bi-globe",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/nginx:alpine",
          alias: "nginx:alpine"
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 536870912, sizeString: "512MiB" },
          disk: { sizeBytes: 5368709120, sizeString: "5GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 16. Node.js 22 LTS (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "node",
    name: "Node.js 22 LTS",
    description: "Modern JavaScript runtime environment for backend microservices",
    category: "Application Containers",
    icon: "bi-filetype-js",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/node:22-alpine",
          alias: "node:22-alpine"
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 17. Python 3.12 (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "python",
    name: "Python 3.12",
    description: "Standard Python application runtime for scripting and AI services",
    category: "Application Containers",
    icon: "bi-filetype-py",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/python:3.12-slim",
          alias: "python:3.12-slim"
        },
        hardware: {
          cpu: { cores: 2 },
          memory: { sizeBytes: 1073741824, sizeString: "1GiB" },
          disk: { sizeBytes: 10737418240, sizeString: "10GiB", pool: "default" }
        }
      }
    }
  },

  // ---------------------------------------------------------------------------
  // 18. Alpine Linux Minimal (OCI Application Container)
  // ---------------------------------------------------------------------------
  {
    id: "alpine-oci",
    name: "Alpine Linux (OCI)",
    description: "Ultra-lightweight security-oriented 5MB base container",
    category: "Application Containers",
    icon: "bi-box",
    variants: {
      "application-container": {
        provider: "podman",
        runtimeType: "podman",
        profile: "service",
        badge: "OCI Container",
        source: {
          type: "oci",
          reference: "docker.io/library/alpine:latest",
          alias: "alpine:latest"
        },
        hardware: {
          cpu: { cores: 1 },
          memory: { sizeBytes: 268435456, sizeString: "256MiB" },
          disk: { sizeBytes: 2147483648, sizeString: "2GiB", pool: "default" }
        }
      }
    }
  }
];

export class ComponentSourceResolver {
  static getCatalog() {
    return COMPONENT_CATALOG;
  }

  /**
   * List catalog items filtered by runtimeType, profile, and category.
   * Flattens variants into discrete selectable catalog cards for dialogs.
   */
  static list(filter = {}) {
    const { runtimeType, profile, category } = filter;
    const items = [];

    for (const entry of COMPONENT_CATALOG) {
      if (category && entry.category !== category) continue;

      for (const [variantKey, variant] of Object.entries(entry.variants || {})) {
        if (runtimeType && variant.runtimeType !== runtimeType) continue;
        if (profile && profile !== "all" && variant.profile !== profile) continue;

        // Construct catalog card representation
        items.push({
          id: entry.id,
          variantKey,
          name: variant.badge && variant.badge !== "System Container"
            ? `${entry.name} (${variant.badge})`
            : entry.name,
          baseName: entry.name,
          description: entry.description,
          category: entry.category,
          icon: entry.icon,
          profile: variant.profile || "console",
          badge: variant.badge || (variant.runtimeType === "incus-vm" ? "Virtual Machine" : "System Container"),
          release: variant.release || "",
          runtimeType: variant.runtimeType,
          provider: variant.provider,
          requiresIso: Boolean(variant.requiresIso),
          source: variant.source,
          hardware: variant.hardware,
          security: variant.security || {}
        });
      }
    }

    return items;
  }

  static resolve(catalogId, variant = "system-container") {
    const entry = COMPONENT_CATALOG.find(c => c.id === catalogId);
    if (!entry) {
      throw new Error(`Catalog item '${catalogId}' not found`);
    }
    const resolvedVariant = entry.variants[variant];
    if (!resolvedVariant) {
      throw new Error(`Variant '${variant}' not available for ${catalogId}`);
    }
    return {
      ...resolvedVariant,
      catalogId: entry.id,
      name: entry.name
    };
  }
}

export const ComponentCatalog = ComponentSourceResolver;
