import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const unit = name => readFile(new URL(`../../systemd/${name}`, import.meta.url), "utf8");

describe("gateway systemd confinement", () => {
  test("gateway is unprivileged and local-only", async () => {
    const source = await unit("user-session-gateway.service");
    expect(source).not.toContain("User=appmage-gateway");
    expect(source).toContain("APPMAGE_GATEWAY_HOST=127.0.0.1");
    expect(source).toContain("NoNewPrivileges=yes");
    expect(source).not.toContain("APPMAGE_ALLOW_UNSAFE_COMMAND_RPC");
  });

  test("user runtime owns its private socket and follows the user manager lifecycle", async () => {
    const service = await unit("user-session-server@.service");
    expect(service).toContain("User=%i");
    expect(service).not.toContain("Group=appmage-gateway");
    expect(service).toContain("BindsTo=user@%i.service");
    expect(service).toContain("--unix=/run/appmage/sessions/%i/runtime.sock");
    expect(service).toContain("APPMAGE_SOCKET_MODE=0600");
    expect(service).toContain("APPMAGE_GATEWAY_USER=user-session-gateway");
    expect(service).not.toContain("PAMName=");
    expect(service).toContain("UMask=0077");
    // Per-user locations come only from the one resolver (user-home-persistence.md section 1b).
    expect(service).toContain("ExecStartPre=+/usr/lib/appmage/appmage-user-dirs %i --env-file /run/appmage/user-dirs/%i.env");
    expect(service).toContain("EnvironmentFile=-/run/appmage/user-dirs/%i.env");
    expect(service).not.toMatch(/^Environment=XDG_(CONFIG|DATA|STATE|CACHE)_HOME=/mu);
    expect(service).toContain("ProtectSystem=yes");
    // An encrypted home caches inside the home: no CacheDirectory= recreating the /var tier.
    expect(service).not.toMatch(/^CacheDirectory=/mu);
  });

  test("a Box container can mount its own /proc and set its cgroup limits", async () => {
    // Rootless podman's pause process inherits this unit's mount namespace (test laptop, qual-03).
    const service = await unit("user-session-server@.service");
    expect(service).not.toMatch(/^\s*(ProtectKernelLogs|ProtectControlGroups|ProtectKernelTunables|ProtectHostname|ProtectClock)=yes/mu);
    expect(service).not.toMatch(/^\s*(ProtectProc|ProcSubset|InaccessiblePaths)=/mu);
  });

  test("the app data move runs once per login and never stops the session environment", async () => {
    const service = await unit("appmage-home-data@.service");
    expect(service).toContain("PartOf=user@%i.service");
    expect(service).toContain("StopWhenUnneeded=yes");
    expect(service).toContain("ExecStart=-/usr/lib/appmage/appmage-user-dirs %i --migrate");
    expect(service).toContain("TimeoutStartSec=30min");
  });

  test("the web shell reads only the cache and data homes, from an optional file", async () => {
    const conf = await unit("appmage-web-shell.conf");
    expect(conf).toContain("EnvironmentFile=-/run/appmage/user-dirs/%U.shell.env");
    expect(conf).not.toMatch(/^Environment=XDG_/mu);
  });
});
