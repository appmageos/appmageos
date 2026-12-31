import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";
import { installTool } from "../src/server/services/machines/boxes/BoxTools.js";

function fixture() {
  const box = { id: randomUUID(), profile: "ubuntu", container: "a".repeat(64), grant: { root: "/private/project" } };
  const worker = "b".repeat(64);
  const calls = [];
  let active = false;
  const runtime = new LinuxBox({ bun: "/test/bun", run: async args => {
    calls.push(args);
    if (args[0] === "container") {
      if (!active) throw Object.assign(new Error("missing"), { code: 125, stderr: "no such container" });
      return { stdout: JSON.stringify([{ Id: worker, Config: { Labels: { "io.appmage.installer": box.id } } }]) };
    }
    if (args[0] === "create") { active = true; return { stdout: worker }; }
    if (args[0] === "rm") active = false;
    if (args.includes("fetch-tool")) return { stdout: "100" };
  } });
  runtime.preflight = async () => {};
  // What a start checks about the network is in box-network-guard.test.js.
  runtime.startOnly = id => runtime.run(["start", id]);
  return { box, runtime, calls, worker };
}

test("tool downloads use an ungranted disposable container and only verified output enters the destination", async () => {
  const { box, runtime, calls, worker } = fixture();
  const generation = await installTool(runtime, box, { command: "editor", integrity: "sha512-expected" }, "https://registry.npmjs.org/editor.tgz");
  const create = calls.find(c => c[0] === "create");
  expect(create).toContain("--pull=never");
  expect(create.join(" ")).not.toContain("/private/project");
  expect(create).toContain("--cap-drop=all");
  expect(calls.find(c => c.includes("sha512-expected"))[1]).toBe(worker);
  const copy = calls.find(c => c[0] === "cp");
  expect(copy[1]).toBe(worker + ":/tmp/installer/package/.");
  expect(copy[2]).toBe(box.container + ":/home/ubuntu/.appmage/tools/" + generation.generation);
  expect(calls.at(-1)).toEqual(["rm", "--force", worker]);
});

test("failed staging clears its own worker and refuses mismatched ownership", async () => {
  const { box, runtime, calls, worker } = fixture();
  await expect(runtime.stageTool(box, async () => { throw new Error("checksum"); })).rejects.toThrow("checksum");
  expect(calls.at(-1)).toEqual(["rm", "--force", worker]);
  runtime.run = async args => {
    expect(args[0]).toBe("container");
    return { stdout: JSON.stringify([{ Id: worker, Config: { Labels: {} } }]) };
  };
  await expect(runtime.clearInstaller(box)).rejects.toThrow("ownership");
});

test("interactive shells see only this Box's selected commands, after the guest's own PATH", async () => {
  const { shellArgs } = await import("../src/server/services/machines/boxes/BoxTools.js");
  const { box } = fixture();
  const generation = randomUUID();
  const args = shellArgs(box, [
    { boxId: box.id, generation, id: "editor" },
    { boxId: randomUUID(), generation: "unrelated" }
  ]);
  expect(args.at(-1)).toBe("/home/ubuntu/.appmage/exports/editor");
  expect(args.join(" ")).toContain('PATH="$PATH:$dir"');
  expect(args.join(" ")).not.toContain("node_modules");
  expect(args.join(" ")).not.toContain("unrelated");
  expect(() => shellArgs(box, [{ boxId: box.id, id: "../../x" }])).toThrow();
});

test("Wine update publishes a verified replacement before removing the old prefix", async () => {
  const { winePrefix } = await import("../src/server/services/machines/boxes/WineBox.js");
  const box = { id: randomUUID(), profile: "wine", container: "a".repeat(64) };
  const app = { id: "editor", installAction: "install_msi", executablePath: "Editor/app.exe", sha256: "1".repeat(64) };
  const previous = { ...app, boxId: box.id, installationId: randomUUID() };
  const prior = winePrefix(previous.installationId);
  const events = [];
  const { BoxManager } = await import("../src/server/services/machines/boxes/BoxManager.js");
  const center = { readState: () => ({ windowsApps: { editor: previous } }) };
  const manager = new BoxManager({ appServer: { getService: () => center } }, {
    run: async () => {},
    preflight: async (_, __, bytes) => expect(bytes).toBe(4096)
  });
  manager.find = () => ({ box: {} });
  manager.saveBox = (_, box) => ({ box });
  const wine = manager.wine;
  wine.execute = async (_, prefix, args) => {
    if (args[0] === "winecfg") return { stdout: "win10" };
    if (args[0] === "wine" && args[1] === "--version") return { stdout: "wine-11.23" };
    if (args[0] === "du") return { stdout: "4096\t" + prior };
    if (args[0] === "sha256sum") return { stdout: app.sha256 + "  archive" };
    if (args[0] === "test" && args[1] === "-f") events.push(["verify", prefix]);
  };
  wine.drainAndRemove = async (_, prefix) => events.push(["discard", prefix]);
  await expect(wine.install(box, app, import.meta.filename, [], previous, async () => {
    throw new Error("catalog unavailable");
  })).rejects.toThrow("catalog unavailable");
  expect(events[0][1]).not.toBe(prior);
  expect(events[1]).toEqual(["discard", events[0][1]]);
  events.length = 0;
  await wine.install(box, app, import.meta.filename, [], previous, async record => {
    expect(record.installationId).not.toBe(previous.installationId);
    events.push(["publish", winePrefix(record.installationId)]);
  });
  expect(events).toEqual([["verify", events[0][1]], ["publish", events[0][1]], ["discard", prior]]);
  events.length = 0;
  await expect(wine.configureApp(box, previous.installationId, "win7")).rejects.toThrow("Windows version change failed");
  expect(events.length).toBe(1);
  expect(events[0][0]).toBe("discard");
  expect(events[0][1]).not.toBe(prior);
  await expect(wine.configureApp(box, randomUUID(), "win10")).rejects.toThrow("installation changed");
  await expect(wine.configureApp({ ...box, id: randomUUID() }, previous.installationId, "win10")).rejects.toThrow("installation changed");
  expect(events.length).toBe(1);
});

test("Wine refuses to unpublish an open application during removal", async () => {
  const { WineBox } = await import("../src/server/services/machines/boxes/WineBox.js");
  const provider = new WineBox({ runtime: {} });
  provider.execute = async (_, prefix, args) => {
    expect(args).toEqual(["timeout", "5", "wineserver", "-w"]);
    throw Object.assign(Error("busy"), {code:124});
  };
  await expect(provider.remove({}, { installationId: randomUUID() }, () => {
    throw Error("must not unpublish");
  })).rejects.toThrow("Close the Windows application");
});

test("idle classification requires only init and its sole keepalive child across Podman versions", async () => {
  const top = "PID       PPID        COMMAND\n1    0    podman-init\n";
  let stdout;
  const runtime = new LinuxBox({run:async () => ({stdout})});
  for (const pid of [2,7,13]) {
    stdout = top + pid + "     1      sleep\n";
    expect(await runtime.isIdle("owned")).toBe(true);
  }
  for (const rows of ["", "7 0 sleep", "1 1 sleep", "7 1 sh", "7 1 sleep\n8 0 bash", "7 1 sleep\n9 1 sleep"]) {
    stdout = top + rows;
    expect(await runtime.isIdle("owned")).toBe(false);
  }
});

test("a late Podman exit is confirmed for the same Box without repeating stop", async () => {
  const { box, runtime } = fixture();
  const running = { id: box.container, running: true, status: "running" };
  const exited = { ...running, running: false, status: "exited" };
  let stops = 0;
  runtime.run = async args => {
    expect(args).toEqual(["stop", "--time", "5", box.container]);
    stops++;
    throw new Error("given PID did not die within timeout");
  };
  const states = [running, running, exited, exited];
  runtime.inspect = async () => states.shift();
  await runtime.stop(box);
  expect(stops).toBe(1);
  for (const other of [null, { ...exited, id: "c".repeat(64) }]) {
    states.push(running, other);
    await expect(runtime.stop(box)).rejects.toThrow("within timeout");
  }
  states.push(running, exited);
  runtime.run = async () => { throw new Error("access denied"); };
  await expect(runtime.stop(box)).rejects.toThrow("access denied");
});
