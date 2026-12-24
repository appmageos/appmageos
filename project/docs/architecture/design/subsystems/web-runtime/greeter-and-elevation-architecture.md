---
title: Login Screen & Administrative Elevation Architecture
status: design-approved
category: Web Runtime
description: Technical preview documentation for Login Screen & Administrative Elevation Architecture.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: concept
---

# Login Screen (Greeter) & Administrative Elevation Architecture

This document describes the unified design for managing system-wide unprivileged settings (like greeter themes) and privileged system-level configurations (like Greetd Automatic Login) using the AppBuilder framework's secure administrative elevation capability.

This page covers the client-side elevation prompt and the RPC-level token check only. For what happens after that token is verified — how an elevated RPC actually reaches root (the `appmage-rootctl` → `org.appmage.Root1` D-Bus daemon → polkit chain), why it can't be bypassed by skipping the Node app, and the design rules for adding a new privileged operation — see [Privilege elevation and root execution](../../../specs/privilege-elevation-and-root-execution.md).

---

## 1. Context Separation & WebKit Sandboxing

In AppMageOS, the desktop is fully partitioned for security:
* **User Session:** Runs under the logged-in user (e.g. `appmage`), storing its own session configs, browser caches, and unprivileged `localStorage`.
* **Login Screen (Greeter):** Runs under the `greeter` system user using a standalone `cage` instance before user authentication.
* **Lock Screen:** Runs in an unprivileged `public` context inside the user session to prevent background scripts from accessing sensitive resources while locked.

Because unauthenticated environments run under separate profiles and user boundaries, they cannot read unprivileged user storage or invoke standard user configuration RPCs.

---

## 2. Decoupled Greeter Configuration System

System-wide Login Screen settings live in `/var/lib/appmage/greeter.json`, which only the login screen's own account and Root1 write ([The login screen](../../../specs/privilege-elevation-and-root-execution.md)):
* **Defaults:** `/usr/share/appmage/web-runtime/apps/system-ui-server/src/server/defaults/greeter.json`
* **Baseline Settings:**
  ```json
  {
    "theme": "dark",
    "allowRootLogin": false,
    "defaultUser": "appmage",
    "wallpaper": "/assets/wallpaper.jpg"
  }
  ```

### Unprivileged Read Channel
Unauthenticated greeter-mode pages (Login Shell and Lock Screen) are assigned the `public` user role. We added `"OSConfigurationRpc.getGreeterSettings"` to the `public` role allowlist inside `/server/roles/public.js`. This allows the Login and Lock screen to read the theme and root login permissions natively before login, preventing delays or race conditions.

---

## 3. Secure Administrative Elevation System

To protect system-wide settings (greeter theme, root login) and Greetd configuration writes (autologin toggle, autologin username), we have implemented strict backend elevation token validation.

### Reusable Frontend Elevation helper
Inside `OsSettingsShell.js`, we established a standard, reusable helper method `ensureElevated()` which leverages the Rust-owned GTK password dialog to obtain a system-wide `settings.system` elevation token and cache it for the active window's session:
```javascript
  async ensureElevated() {
    const token = sessionStorage.getItem("appmage.elevationToken");
    if (token) return token;

    const app = { id: "org.appmage.Settings", name: "Settings" };
    const elevatedToken = await this.requestElevationForApp(app, ["settings.system"]);
    if (elevatedToken) {
      sessionStorage.setItem("appmage.elevationToken", elevatedToken);
      return elevatedToken;
    }
    throw new Error("Administrator elevation not granted.");
  }
```

### Backend Verification Boundary
The following RPC endpoints enforce administrative token verification against `OSElevationService` inside `context.elevationToken`:

1. **`OSConfigurationRpc.getLoginUsers`:**
   Returns a filtered list of regular login users on the system (hiding internal/daemon system accounts from standard users).
2. **`OSConfigurationRpc.saveGreeterSettings`:**
   Saves the modified greeter preferences through Root1 (`LoginScreenSet`), which checks the approval again.
3. **`SystemRpc.enableAutologin` & `SystemRpc.disableAutologin`:**
   Enables or disables Greetd's `initial_session` automatic login section in `/etc/greetd/config.toml`.

---

## 4. Settings Panel Controls & Adaptive UI

The **"Login Screen"** sidebar tab features a premium "Gnome-style" administrator lock:
* **Locked Mode:** 
  Standard/unprivileged users are shown a warning/lock button (`<i class="bi bi-lock-fill"></i> Unlock`) in the top-right header. All form options, sliders, and checkboxes are completely disabled, and the **Automatic Login** section remains hidden.
* **Unlock Trigger:** 
  Clicking **Unlock** prompts the user with the native password dialog. On validation, the settings panel receives the token, fetches the list of system users, and enables all customization options.
* **dropdown Selectors:** 
  Both **Default Login User** and **Auto Login User** options are dynamically populated as HTML `<select>` dropdown lists based on the retrieved Unix regular users list.
* **Saving changes:** 
  Clicking **Apply** invokes the elevated RPC calls with the session's active elevation token, validating and writing both `greeter.json` and `/etc/greetd/config.toml` securely.
