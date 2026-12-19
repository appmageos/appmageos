---
title: OS Backend Architecture
description: Historical design proposal for the AppMageOS per-user backend and transport boundary.
guide: architecture
version: 0.1.0
last_updated: 2026-08-13
maturity: concept
status: superseded
---

# OS Backend Architecture

> Historical design note. The Technical Preview implementation is the per-user `user-session-server` gateway/session runtime; use the OS Core Runtime Migration Specification for current boundaries.
The os-backend is the headless central coordination loop of the operating system. Running natively as an unprivileged background systemd daemon under the user session context, it combines a high-performance Bun runtime engine with Systemd User Targets. It manages all IPC event transport, handles API permission routing, and orchestrates container infrastructure. [1] 
------------------------------
## 1. Dual-Channel Unified Gateway Architecture
The os-backend binds concurrently to two network endpoints on the host machine to separate latency-critical system events from bulk static file streams:

                  ┌─────────────────────────────────────┐
                  │        BUN OS-BACKEND ENGINE        │
                  │   (Single Process Runtime Layer)    │
                  └──────────┬───────────────┬──────────┘
                             │               │
       (Port :7070 Loopback)  ▼               ▼   (/run/ai-os/api.sock)
┌─────────────────────────────────────┐     ┌─────────────────────────────────────┐
│      CHANNEL A: ASSET PROXY         │     │     CHANNEL B: SOCKET.IO CORE       │
│ • Serves Static HTML/JS UI Assets   │     │ • Fast, Bidirectional Event Loop   │
│ • Proxies Local OpenAI API Streams  │     │ • Handles Direct OS/AI Core Tasks  │
│ • Enforces Strict Directory Sandbox │     │ • Provides Auto-Reconnect Handling  │
└─────────────────────────────────────┘     └─────────────────────────────────────┘

## Channel A: The HTTP Proxy Gateway (Binds 127.0.0.1:7070)

Port 7070 is a reserved OS port — no root privileges required, well outside the ephemeral port range (32768–60999), and exclusively owned by os-backend across all user sessions.

* Static Asset Router: Serves application code from isolated system directories. Both core OS apps (`/usr/share/appmage/apps/<app_id>/public/`) and user-installed apps (`/var/lib/apps/<app_id>/public/`) are served transparently through the same proxy path: `http://localhost:7070/apps/<app_id>`. The proxy makes no structural distinction between them — core apps simply have a higher-priority path mount.
* AI API Reverse Proxy: Intercepts incoming web requests directed toward /api/ai/*. It validates security authorization tokens on the fly and streams text chunks transparently to or from local background AI models running on a separate loopback port.

## Channel B: The System Event Core (Binds /run/ai-os/api.sock)

* Socket.io Over UNIX Sockets: Bypasses networking stacks by running your Socket.io core protocol over a local Linux Unix Domain Socket file descriptor. This handles all system state notifications (file browser indexing, hardware state polling, network configuration updates) with near-zero latency. [2] 

------------------------------
## 2. Android-Style Permission Gating & Token Firewall
To block unauthorized or untrusted third-party apps from calling local APIs, the backend enforces a rigorous Token Verification Pipeline:

[App Launces via UI] ──► [Shell asks Backend] ──► [Bun generates UUID Token]
                                                        │
┌───────────────────────────────────────────────────────┘
│ (Token injected into App WebView window runtime)
▼
[App sends request to /api/ai] ──► [Bun compares Token vs Manifest] ──► [Allow / Deny]


   1. Token Generation: When os-shell launches a .desktop file, it calls Bun via the Unix socket. Bun reads the application’s configuration manifest, cross-checks its allowed capability flags (e.g., ["ai_inference"]), and generates an ephemeral cryptographic session token string (UUIDv4).
   2. The Runtime Validation Matrix: When a web client sends an operation request through the Socket.io pipe or the HTTP endpoint, it must present this authorization token inside its handshake metadata or header array (X-AI-OS-Token).
   3. Strict Gating Policy: Bun implements an internal check loop before executing any operation:
   
   function validateRequest(appId, token, requestedAction) {
       const session = activeSessions.get(token);
       if (!session || session.appId !== appId) return false;
   
       // Match explicit capability array permissions
       return session.allowedPermissions.includes(requestedAction);
   }
   
   If an application attempts an undeclared call (such as a calculator app attempting to read /etc/ via a file API), Bun flatly terminates the socket connection instantly.

------------------------------
## 3. Systemd Process & Container Management
The backend completely outsources low-level process isolation, access control, and scheduling limits to the Linux kernel by interfacing directly with Systemd's D-Bus API. It does not run apps as naked background child processes.

┌────────────────────────────────────────────────────────┐
│               BUN BACKEND CORE ENGINE                  │
└───────────────────────────┬────────────────────────────┘
                            │ (D-Bus Lifecycle Controls)
                            ▼
┌────────────────────────────────────────────────────────┐
│                 SYSTEMD USER RUNTIME                   │
├───────────────────┬───────────────────┬────────────────┤
│  App Instance A   │  App Instance B   │ App Instance C │
│ (Static Web Asset)│ (Binary Service)  │ (OCI Container)│
│  [No Process]     │ [systemd-service] │ [podman unit]  │
└───────────────────┴───────────────────┴────────────────┘

## A. Static Layout Resolution
If an app package manifest specifies type: "static", Bun spawns no systemd service loops. It simply handles path resolutions within the proxy gateway layer when static files are pulled by the visual interface.
## B. Native Binary Sandboxing
If an app specifies type: "fullstack", Bun initializes a programmatic runtime unit directly over the systemd workspace (~/.config/systemd/user/app-<app_id>.service):

* Execution Mapping: Points ExecStart= straight to the application's declared localized entry point (e.g., /usr/bin/bun run ./backend/index.js).
* Hardware Cgroup Caps: Restricts hardware resource hogging by appending MemoryMax= and CPUQuota= options extracted dynamically from the app's configuration script.

## C. Isolated Container Execution
If an app specifies type: "container", Bun maps the execution layer through systemd unit wrappers invoking an unprivileged OCI runtime engine (like podman or docker in rootless mode):

* Unit Configuration: ExecStart=/usr/bin/podman run --net=none -v /run/ai-os:/run/ai-os:ro <image_name>
* Absolute Isolation: The target application stack container runs completely cut off from external hardware network routes. It can communicate with the outside world only by streaming encrypted event frames back to the core host through the shared, authenticated local Unix domain socket file descriptor. [3] 

------------------------------
## 4. Technical Configuration Blueprint
The backend deployment pipeline handles configuration layout rules natively inside your master mkosi package stack:

* Execution Context: Runs as a standard user session service daemon (/usr/lib/systemd/user/os-core-backend.service). This ensures it inherits zero raw system root execution permissions.
* Socket Hardening: The file location path (/run/ai-os/) uses strict POSIX configuration parameters enforced via systemd configuration settings:

RuntimeDirectory=ai-os
RuntimeDirectoryMode=0750

This physically blocks foreign users or un-entitled processes on the machine from reading, writing, or discovering the existence of your backend API sockets.

------------------------------
We have locked down the operational specifications for the system engine infrastructure.
Are you ready to advance to the final step, Step 4: Creating the Complete Application Package Specification, Permission Manifest Schema, and App Lifecycle Contract?

[1] [https://blog.stackademic.com](https://blog.stackademic.com/inside-a-1-million-rps-backend-architecture-ce756bfd3942)
[2] [https://dl.acm.org](https://dl.acm.org/doi/10.1145/3672197.3673438)
[3] [https://www.linkedin.com](https://www.linkedin.com/posts/maxwell-skinner_i-built-a-lightweight-background-daemon-for-activity-7464049293532815360-Kkd4)
