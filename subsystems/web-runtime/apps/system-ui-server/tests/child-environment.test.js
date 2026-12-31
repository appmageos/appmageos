// What a program started by the session server gets: a built environment without the server's secrets.
// The values here are made up; "canary" marks what must never reach a program, a command or a file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { childEnvironment, isSecretName, personEnvironment, reachesPrograms } from "../../user-session-server/src/runtime-kit/index.js";
import OSProcessService from "../src/server/services/OSProcessService.js";
import PtySessionService from "../src/server/services/PtySessionService.js";

const kit = path.resolve(import.meta.dirname, "../../user-session-server/src");
const user = { username: "x", uid: 1000, home: "/home/x", runtimeDir: "/run/user/1000" };

function withEnv(values, run) {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { return run(); } finally {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

test("only listed names pass, and a secret never does", () => {
  const env = childEnvironment({}, {
    HOME: "/home/x", LC_TIME: "ta_IN.UTF-8", XDG_DATA_HOME: "/d", WAYLAND_DISPLAY: "wayland-1", APPMAGE_PORTAL_URL: "https://p.test",
    APPMAGE_GOOGLE_CLIENT_SECRET: "canary", APPMAGE_WA_API_TOKEN: "canary", XDG_SESSION_KEY: "canary", OPENAI_API_KEY: "canary",
    SOMETHING_NEW: "canary", INVOCATION_ID: "canary", JOURNAL_STREAM: "canary", CREDENTIALS_DIRECTORY: "canary",
  });
  assert.deepEqual(env, { HOME: "/home/x", LC_TIME: "ta_IN.UTF-8", XDG_DATA_HOME: "/d", WAYLAND_DISPLAY: "wayland-1", APPMAGE_PORTAL_URL: "https://p.test" });
});

test("a caller names what a program needs besides, and can take a variable away", () => {
  const env = childEnvironment({ APPMAGE_ELEVATION_TOKEN: "given", DISPLAY: null, N: 1 }, { DISPLAY: ":0" });
  assert.deepEqual(env, { APPMAGE_ELEVATION_TOKEN: "given", N: "1" });
});

test("names of secrets are told from names about them", () => {
  for (const name of ["APPMAGE_GOOGLE_CLIENT_SECRET", "GEMINI_API_KEY", "DB_PASSWORD", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "APPMAGE_X_CREDENTIALS"]) assert.equal(isSecretName(name), true, name);
  for (const name of ["APPMAGE_GREETER_TOKEN_SECRET_FILE", "APPMAGE_SESSION_TOKEN_TTL_MS", "XDG_RUNTIME_DIR", "XKB_KEYMAP", "PATH", "KEYBOARD_LAYOUT"]) assert.equal(isSecretName(name), false, name);
});

test("a command of the person carries no value of the environment, only the names", () => {
  const service = Object.create(OSProcessService.prototype);
  service.nativePreferences = () => ({ APPMAGE_THEME: "canary-theme" });
  withEnv({ APPMAGE_GOOGLE_CLIENT_SECRET: "canary", XDG_DATA_HOME: "/canary-data" }, () => {
    for (const transientUnit of [false, true, "blocking"]) {
      const { file, args, env } = service.buildUserCommand(["/usr/bin/true"], { transientUnit, user });
      assert.doesNotMatch([file, ...args].join(" "), /canary/u);
      assert.equal(env.APPMAGE_GOOGLE_CLIENT_SECRET, undefined);
      assert.equal(env.XDG_DATA_HOME, "/canary-data");
      assert.equal(env.APPMAGE_THEME, "canary-theme");
    }
    assert.ok(service.buildUserCommand(["/usr/bin/true"], { transientUnit: true, user }).args.includes("--setenv=APPMAGE_THEME"));
  });
});

test("a failed command's error message says nothing about the environment", async () => {
  const service = Object.create(OSProcessService.prototype);
  service.nativePreferences = () => ({});
  const result = await withEnv({ XDG_DATA_HOME: "/canary-data" }, () => service.runUserCommand(["sh", "-c", "exit 3"], { user }));
  assert.equal(result.code, 3);
  assert.doesNotMatch(result.error, /canary/u);
});

test("the session server's secrets leave its environment at once, and it can still read them", () => {
  const script = `
    import ${JSON.stringify(path.join(kit, "session/take-secrets.js"))};
    const { serverSecret } = await import(${JSON.stringify(path.join(kit, "runtime-kit/index.js"))});
    const { execSync } = await import("node:child_process");
    const inherited = execSync("env").toString();
    process.stdout.write(JSON.stringify({ own: process.env.APPMAGE_GOOGLE_CLIENT_SECRET ?? null, inherited: inherited.includes("canary"), read: serverSecret("APPMAGE_GOOGLE_CLIENT_SECRET"), id: process.env.APPMAGE_GOOGLE_CLIENT_ID }));`;
  const out = JSON.parse(execFileSync(process.execPath, ["-e", script], { env: { ...process.env, APPMAGE_GOOGLE_CLIENT_SECRET: "canary", APPMAGE_GOOGLE_CLIENT_ID: "public" } }).toString());
  assert.deepEqual(out, { own: null, inherited: false, read: "canary", id: "public" });
});

test("taking the secrets is the session server's first import", async () => {
  const first = (await readFile(path.join(kit, "session/main.js"), "utf8")).split("\n").find((line) => line.startsWith("import"));
  assert.match(first, /^import "\.\/take-secrets\.js";/u);
});

/** Every name the session server is started with: its unit, the resolver's file and the two of the computer. */
async function serverNames() {
  const [unit, userDirs] = await Promise.all([
    readFile(path.join(kit, "../systemd/user-session-server@.service"), "utf8"),
    readFile(path.resolve(import.meta.dirname, "../../../../../mkosi.extra/usr/lib/appmage/appmage_user_dirs.py"), "utf8"),
  ]);
  const set = new Set([
    ...[...unit.matchAll(/^Environment=(\w+)=/gmu)].map((m) => m[1]),
    ...[...userDirs.matchAll(/["']((?:XDG|APPMAGE|FLATPAK)_[A-Z_]+)["']/gu)].map((m) => m[1]),
    "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", // systemd's, for User=
    "APPMAGE_PORTAL_URL", "APPMAGE_GOOGLE_CLIENT_ID", "APPMAGE_GOOGLE_CLIENT_SECRET", // endpoints.env, online-accounts.env
  ]);
  assert.ok(set.size > 15, [...set].join(" "));
  return { unit, set };
}

test("everything the session server's unit and its files set reaches programs, except what is the server's own", async () => {
  const { unit, set } = await serverNames();
  const files = [...unit.matchAll(/^EnvironmentFile=-?(\S+)/gmu)].map((m) => m[1]);
  assert.deepEqual(files, ["/run/appmage/user-dirs/%i.env", "/etc/appmage/endpoints.env", "/etc/appmage/online-accounts.env"], "a new file: decide which of its names reach programs");
  assert.deepEqual([...set].filter((name) => !reachesPrograms(name)).sort(), ["APPMAGE_GATEWAY_USER", "APPMAGE_GOOGLE_CLIENT_ID", "APPMAGE_GOOGLE_CLIENT_SECRET", "APPMAGE_SOCKET_MODE", "NODE_ENV"]);
});

test("a Terminal tab gets a person's environment: of everything the server is started with, these names and no other", async () => {
  const { set } = await serverNames();
  const service = Object.create(PtySessionService.prototype);
  const given = Object.fromEntries([...set].map((name) => [name, `server-${name}`]));
  const tab = withEnv(given, () => personEnvironment(service.buildEnvironment(user, "/bin/bash", "default")));
  assert.deepEqual([...set].filter((name) => name in tab).sort(), ["FLATPAK_USER_DIR", "HOME", "LANG", "LOGNAME", "PATH", "SHELL", "SSH_AUTH_SOCK", "USER",
    "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"], "a new value of the server: decide whether a person's shell gets it");
  assert.deepEqual(Object.keys(tab).filter((name) => name.startsWith("APPMAGE_")).sort(), ["APPMAGE_TERMINAL_NOTIFICATIONS", "APPMAGE_TERMINAL_PROFILE"]);
  assert.equal(tab.SSH_AUTH_SOCK, "server-SSH_AUTH_SOCK");
});

test("a program of the person that starts from the launcher isn't told it runs in production", () => {
  const service = Object.create(OSProcessService.prototype);
  service.nativePreferences = () => ({});
  withEnv({ NODE_ENV: "production" }, () => {
    const { env, args } = service.buildUserCommand(["true"], { transientUnit: true, user });
    assert.equal(env.NODE_ENV, undefined);
    assert.ok(!args.includes("--setenv=NODE_ENV"));
  });
});

test("a desktop with a proxy, another language, an input method and a screen reader keeps them in every program", () => {
  const desktop = {
    http_proxy: "http://p:3128", HTTPS_PROXY: "http://p:3128", no_proxy: "localhost", SSL_CERT_FILE: "/c.pem",
    LANG: "ta_IN.UTF-8", LANGUAGE: "ta", LC_MESSAGES: "ta_IN.UTF-8", LC_NUMERIC: "de_DE.UTF-8", TZ: "Asia/Kolkata",
    XMODIFIERS: "@im=ibus", GTK_IM_MODULE: "ibus", QT_IM_MODULE: "ibus",
    GTK_MODULES: "gail:atk-bridge", QT_ACCESSIBILITY: "1", AT_SPI_BUS_ADDRESS: "unix:path=/a", SPEECHD_ADDRESS: "unix_socket", ORCA_SETTINGS: "x",
    PULSE_SERVER: "unix:/p", PIPEWIRE_REMOTE: "pipewire-0", CUPS_SERVER: "/run/cups/cups.sock", SANE_CONFIG_DIR: "/etc/sane.d",
    FLATPAK_USER_DIR: "/f", CONTAINERS_STORAGE_CONF: "/s.conf", LIBVA_DRIVER_NAME: "radeonsi", GST_PLUGIN_PATH: "/g",
  };
  assert.deepEqual(childEnvironment({}, desktop), desktop);
  const service = Object.create(OSProcessService.prototype);
  service.nativePreferences = () => ({});
  withEnv(desktop, () => {
    const { env, args } = service.buildUserCommand(["true"], { transientUnit: true, user });
    for (const [name, value] of Object.entries(desktop)) {
      assert.equal(env[name], value);
      assert.ok(args.includes(`--setenv=${name}`), name);
    }
  });
});
