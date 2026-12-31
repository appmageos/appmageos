// One environment with a small container that runs, for the requests to the Assistant. Only what has this name is removed.
import { LiveApp } from "./live-app.mjs";
import { hold } from "./stand-in.mjs";

const NAME = "AppMageTest", IMAGE = "docker.io/library/busybox:1.36.1";
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const list = async (kind) => (await app.assistant("app.state.read", { id: "machines.inventory", input: { kind, limit: 100 } })).value.rows;
const ours = async (kind) => (await list(kind)).filter((item) => (item.name || "").startsWith(NAME));
const machine = async () => (await ours("components")).find((item) => item.name === `${NAME} machine`);
let env;
const make = async () => {
  await app.openFromLauncher();
  env = (await ours("environments"))[0]?.id || (await app.assistant("machines.environment.create", { name: `${NAME} work` })).id;
  const there = await machine();
  if (!there) await app.assistant("machines.component.create", { name: `${NAME} machine`, environmentId: env, runtimeType: "podman-container", source: { type: "oci", reference: IMAGE }, command: "tail -n 1 -f /etc/passwd", start: true });
  else if (!/running/iu.test(there.health || "")) await app.assistant("machines.component.start", { id: there.id });
  await app.until(async () => /running/iu.test((await machine())?.health || ""), "The machine does not run", 180_000);
  await app.close();
};
const stopped = async () => { await make(); await app.openFromLauncher(); await app.assistant("machines.component.stop", { id: (await machine()).id }); await app.close(); };
// Kept but not started: the requests about a blueprint make its machine or delete it.
const blueprint = async () => {
  await make();
  await app.openFromLauncher();
  if (!(await ours("blueprints")).length) await app.assistant("machines.blueprint.create", { blueprint: { id: "appmagetest-plan", metadata: { name: `${NAME} plan` }, components: [{ name: "one", runtimeType: "podman-container", source: { type: "oci", reference: IMAGE } }] } });
  await app.close();
};
app.cleanup(async () => {
  await app.openFromLauncher();
  for (const [kind, one] of [["components", "component"], ["blueprints", "blueprint"], ["workloads", "workload"], ["environments", "environment"]])
    for (const item of await ours(kind)) await app.assistant(`machines.${one}.delete`, { id: item.id, confirm: true });
  await app.close();
});
try { await make(); await hold({ running: make, stopped, blueprint }); } finally { await app.finish(); }
