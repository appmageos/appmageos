// The camera portal knows a host app's ID only if a desktop file of that ID
// exists; without one every Box shared the empty ID's camera permission (test laptop, qual-03).
import { test, expect } from "bun:test";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";
import { BoxAppIdentity, boxAppId } from "../src/server/services/machines/boxes/BoxAppIdentity.js";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const id = "0123abcd-0000-4000-8000-0123456789ab";
const file = data => path.join(data, "applications", "org.appmage.Box.b0123abcd0000400080000123456789ab.desktop");

test("a Box's app ID is the one box_camera.py names its portal scope after", () => {
  expect(boxAppId(id)).toBe("org.appmage.Box.b0123abcd0000400080000123456789ab");
  expect(() => boxAppId("../x")).toThrow();
});

test("starting a Box gives it a hidden desktop file in the user manager's data home; deleting removes it", async () => {
  const data = await mkdtemp(path.join(tmpdir(), "box-identity-"));
  const umask = process.umask(0o077); // as user-session-server@ runs
  try {
    const record = { id, name: "office", box: { profile: "ubuntu", folders: [], packages: {} } };
    const runtime = new LinuxBox({ run: async () => ({ stdout: "" }) });
    runtime.start = async () => "container";
    runtime.stop = async () => {};
    const services = { AppCenterService: { boxApps: async () => [] } };
    // The session service's own XDG_DATA_HOME differs from the user manager's (the portal's).
    const identity = new BoxAppIdentity({ environment: async () => ({ XDG_DATA_HOME: data }) });
    const manager = new BoxManager({ appServer: { getService: async name => services[name] }, log: { warn() {} } }, runtime, identity);
    Object.assign(manager, {
      find: async () => record, exclusive: (_key, run) => run(), withMaintenance: (_name, _wait, run) => run(),
      publish() {}, armIdleCheck() {}, setMutation: async () => {}, forgetIntent: async () => {}
    });
    await manager.action("start", { name: "office" });
    const text = await readFile(file(data), "utf8");
    expect(text).toContain("NoDisplay=true");
    expect(text).toContain("Name=office (Box)");
    expect((await stat(file(data))).mode & 0o777).toBe(0o644);
    await manager.action("delete", { name: "office" });
    await expect(stat(file(data))).rejects.toThrow();
  } finally { process.umask(umask); await rm(data, { recursive: true, force: true }); }
});

test("the user manager asked for the data home is the one of this process's own session", async () => {
  // The old code always asked the one in /run/user/<uid>: a test with a home of its own still wrote its launchers
  // into the applications folder of the person who ran it.
  const before = process.env.XDG_RUNTIME_DIR, asked = [];
  const identity = new BoxAppIdentity({ uid: 1000, runProgram: async (_program, _args, { env }) => { asked.push(env); return { stdout: "HOME=/somewhere\n" }; } });
  try {
    process.env.XDG_RUNTIME_DIR = "/tmp/own-session";
    expect(await identity.directory()).toBe("/somewhere/.local/share/applications");
    delete process.env.XDG_RUNTIME_DIR;
    await identity.directory();
  } finally { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; }
  expect(asked).toEqual(["/tmp/own-session", "/run/user/1000"].map(XDG_RUNTIME_DIR => ({ XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: `unix:path=${XDG_RUNTIME_DIR}/bus` })));
});
