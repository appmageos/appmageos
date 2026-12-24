import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionRouter } from "../../src/gateway/SessionRouter.js";

const unit = name => readFile(new URL(`../../systemd/${name}`, import.meta.url), "utf8");

describe("gateway systemd confinement", () => {
  test("gateway is unprivileged and local-only", async () => {
    const source = await unit("user-session-gateway.service");
    // It answers every local program: no root, no capability, no home folder in sight.
    expect(source).toMatch(/^User=user-session-gateway$/mu);
    expect(source).toMatch(/^CapabilityBoundingSet=$/mu);
    expect(source).toMatch(/^ProtectHome=yes$/mu);
    // What only root can read reaches it as a credential; what it writes is one folder of its own.
    expect(source).toMatch(/^LoadCredential=session-key:/mu);
    expect(source).toMatch(/^LoadCredential=greeter-secret:/mu);
    expect((await unit("user-session-runtime.tmpfiles.conf"))).toMatch(/^d \/run\/appmage\/session-capabilities 0700 user-session-gateway user-session-gateway -$/mu);
    expect(source).toContain("APPMAGE_GATEWAY_HOST=127.0.0.1");
    expect(source).toContain("NoNewPrivileges=yes");
    expect(source).not.toContain("APPMAGE_ALLOW_UNSAFE_COMMAND_RPC");
  });

  test("only root writes the stores every account uses", async () => {
    const conf = await unit("user-session-runtime.tmpfiles.conf");
    for (const store of ["ai-models/llm", "ai-models/embed", "ai-models/stt", "ai-models/tts", "assets/objects/sha256"]) expect(conf).toContain(`d /var/lib/appmage/${store} 0755 root root -`);
    for (const line of conf.split("\n").filter((text) => /ai-models|assets/u.test(text) && !text.startsWith("#"))) expect(line).not.toMatch(/ [0-7]?[0-7]{2}[2367] |o::rw/u);
  });

  test("an account's session secret is there before anything of the session asks for a token", async () => {
    expect(await unit("appmage-home-data@.service")).toMatch(/^ExecStart=-\/usr\/lib\/appmage\/ensure-session-secret %i$/mu);
    expect(await unit("user-session-server@.service")).toMatch(/^ExecStartPre=-\+\/usr\/lib\/appmage\/ensure-session-secret %i$/mu);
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

describe("a session that is still starting", () => {
  test("its folder is closed to the gateway until the socket is there, and that is not an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "appmage-starting-"));
    try {
      const uid = String(process.getuid());
      await mkdir(join(root, "sessions", uid), { recursive: true });
      await chmod(join(root, "sessions", uid), 0o000);
      const sessions = new SessionRouter({ socketRoot: join(root, "sessions"), authenticate: () => ({ uid, appId: "user-session-server" }) });
      const session = await sessions.resolve(new Request("http://localhost/", { headers: { authorization: "Bearer token" } }));
      expect(session.socket).toBe(join(root, "sessions", uid, "runtime.sock"));
      expect(await sessions.runtimeIsListening(uid)).toBe(false);
    } finally {
      await chmod(join(root, "sessions", String(process.getuid())), 0o700);
      await rm(root, { recursive: true, force: true });
    }
  });
});
