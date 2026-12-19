---
title: Whole-OS Structured Logging Guide
description: Complete developer reference for structured logging across Server, RPC, Client UI Components, Rust Shell, Python D-Bus Daemons, and Shell Scripts in AppMageOS.
guide: developer
version: 1.0.0
last_updated: 2026-08-30
maturity: preview
document_stage: active
---

# Whole-OS Structured Logging Guide

This document is the authoritative developer reference for structured logging and telemetry across the AppMageOS ecosystem.

## Core Principles

1. **Zero Raw Console / Print in Production**: Raw `console.log`, `console.warn`, `console.error`, and `print()` are strictly prohibited in production code. Static invariants are enforced via `tests/no-raw-console-in-prod.test.js`.
2. **Deterministic Context & Provenance**: Every log statement automatically captures its origin component name (e.g. `[os-core:UserAccountService]`, `[OsDesktopRoot]`, `[SettingsApp]`).
3. **Automated Secret Redaction**: All log sinks automatically sanitize and redact credentials, tokens (`accessToken`, `sessionString`), passwords, and private keys.
4. **Zero Prototype Pollution**: Client logging avoids polluting `Object.prototype`, preserving pristine JavaScript engine hidden classes and $O(1)$ fast field lookups.

---

## 1. Codebase Level Logging Patterns

### A. Server Services & Daemons (Bun / Node)

All server services must extend `BaseService` or `BaseClass` (from `../runtime-kit/index.js`), or initialize a scoped `Logger`:

```js
import { BaseService } from "../runtime-kit/index.js";

export class UserAccountService extends BaseService {
  constructor(appServer) {
    super(appServer);
    // this.log is automatically bound to [os-core:UserAccountService]
  }

  async addAccount(accountData) {
    this.log.info("Adding user account:", { username: accountData.username, provider: accountData.providerId });
    try {
      // ...
    } catch (err) {
      this.log.error("Failed to add user account:", err);
      throw err;
    }
  }
}
```

For standalone server modules or factories without class inheritance:
```js
import { Logger } from "../runtime-kit/index.js";

const log = Logger.getLogger("os-core", "AccountProviderRegistry");
log.info("Registry initialized successfully");
```

---

### B. Server RPC Classes

All RPC classes extend `BaseRpc` or `BaseClass`:

```js
import { BaseRpc } from "../runtime-kit/index.js";

export class DesktopWindowRpc extends BaseRpc {
  async openWindow(params, context) {
    this.log.info("Opening window for appId:", params.appId);
    return { success: true };
  }
}
```

---

### C. Client UI Components (WebKit / Browser)

Client custom elements and UI components extend `DesktopComponentBase` or `ComponentBase`:

```js
import { DesktopComponentBase } from "../core/DesktopComponentBase.js";

export class OsSettingsApp extends DesktopComponentBase {
  constructor(appClient, config) {
    super(appClient, config); // MUST be first line in derived constructors!
    this.log.info("Settings component initialized");
  }

  onThemeChange(theme) {
    this.log.info("Theme changed to:", theme);
  }
}
```

> [!IMPORTANT]
> **JavaScript Derived Constructor Rule**: `super(appClient, config)` MUST always be the first statement in any derived component constructor before accessing `this.log` or any other property on `this`.

---

### D. Plain Client Helper Classes & Settings Panels

Plain client classes (which do not inherit from `ComponentBase`) define a class-level getter or own-property logger:

```js
export class AppearancePanel {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger)
      ? new window.Logger("AppearancePanel")
      : console);
  }

  applyAccentColor(color) {
    this.log.info("Applying accent color:", color);
  }
}
```

For classes with static utility methods:
```js
export class ScriptLoader {
  static get log() {
    return (typeof window !== "undefined" && window.Logger)
      ? new window.Logger("ScriptLoader")
      : console;
  }

  static async load(src) {
    this.log.info("Loading script:", src);
  }
}
```

---

### E. Python Daemons & D-Bus Services (`org.appmage.Root1`)

Privileged system daemons and root execution helpers use `systemd.journal` / standard Python `logging` configured with structured extra keys:

```python
import logging
from systemd import journal

logger = logging.getLogger("appmage-rootctl")
logger.addHandler(journal.JournalHandler())
logger.setLevel(logging.INFO)

logger.info(
    "Executing privileged disk resize",
    extra={
        "APPMAGE_COMPONENT": "os-root:DiskService",
        "APPMAGE_EVENT": "disk.resize",
        "PRIORITY": 6,
    }
)
```

---

### F. Rust Native Desktop Shell (`shell`)

The desktop shell uses `tracing` and structured spans:

```rust
use tracing::{info, warn, error, instrument};

#[instrument(skip(webview))]
pub fn create_layer_surface(webview: &webkit6::WebView, config: &SurfaceConfig) {
    info!(surface_id = %config.id, layer = ?config.layer, "Creating native layer-shell surface");
}
```

---

### G. Shell Scripts (`scripts/lib/log.sh`)

Bash scripts and build automations source standard logging helpers:

```bash
source "$(dirname "$0")/lib/log.sh"

log_info "Synchronizing app runtime..."
log_warn "Subsystem sysext is unmerged during sync"
log_error "Failed to restart session server"
```

---

## 2. Invariant Gate & Automated Validation

Every build and CI cycle executes static architecture invariants via `subsystems/web-runtime/apps/system-ui-server/tests/no-raw-console-in-prod.test.js`:

1. **Zero Raw `console.*`**: Statically audits all JavaScript/TypeScript files across `subsystems/` and `src/` to ensure no raw `console.log/warn/error/info/debug` exist in production code.
2. **Logger In-Scope Availability**: Asserts that every call to `this.log`, `log.*`, or `print.*` has a valid in-scope declaration or class getter.
3. **Syntax & ESM Invariant**: Parses 100% of client ECMAScript modules using Node.js `vm.SourceTextModule` to catch syntax errors ahead of runtime.
4. **Derived Constructor Ordering**: Statically guarantees no derived class constructor accesses `this` before `super()`.

Run the test suite locally:
```bash
node --experimental-vm-modules subsystems/web-runtime/apps/system-ui-server/tests/no-raw-console-in-prod.test.js
```
