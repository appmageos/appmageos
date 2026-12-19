// Bundled and executed inside a disposable guest. Exercise standard desktop interfaces from the guest.
import dbus from "../../../system-ui-server/src/server/helpers/dbus.js";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { once } from "node:events";

assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/tmp/appmage-session/bus");
const bus = dbus.sessionBus();
try {
  const object = await bus.getProxyObject("org.freedesktop.DBus", "/org/freedesktop/DBus");
  const names = await object.getInterface("org.freedesktop.DBus").ListNames();
  assert.ok(!names.includes("org.freedesktop.systemd1"));
  const name = "org.freedesktop.Notifications";
  const app = (await bus.getProxyObject(name, "/org/freedesktop/Notifications")).getInterface(name);
  const action = once(app, "ActionInvoked");
  const closed = once(app, "NotificationClosed");
  const id = await app.Notify("Editor", 0, "", "Document", "Ready", ["open", "Open"], {}, -1);
  assert.deepEqual(await action, [id, "open"]);
  await app.CloseNotification(id);
  assert.deepEqual(await closed, [id, 3]);
  const done = Promise.withResolvers();
  const activated = Promise.withResolvers();
  class Item extends dbus.interface.Interface {
    get Title() { return "Box demo"; }
    get IconPixmap() { return [[1, 1, Buffer.from([255, 42, 10, 88])]]; }
    get Menu() { return "/demo/menu"; }
    Activate(x, y) { activated.resolve([x, y]); }
  }
  Item.configureMembers({
    properties: { Title: { signature: "s", access: "read" }, IconPixmap: { signature: "a(iiay)", access: "read" },
      Menu: { signature: "o", access: "read" } },
    methods: { Activate: { inSignature: "ii", outSignature: "" } }
  });
  class Menu extends dbus.interface.Interface {
    GetLayout() { return [2, [0, {}, [new dbus.Variant("(ia{sv}av)", [8, { label: new dbus.Variant("s", "Open") }, []])]]]; }
    Event(number, event) { done.resolve([number, event]); }
  }
  Menu.configureMembers({ methods: {
    GetLayout: { inSignature: "iias", outSignature: "u(ia{sv}av)" },
    Event: { inSignature: "isvu", outSignature: "" }
  } });
  bus.export("/demo/menu", new Menu("com.canonical.dbusmenu"));
  bus.export("/demo/item", new Item("org.kde.StatusNotifierItem"));
  const watch = "org.kde.StatusNotifierWatcher";
  const watcher = (await bus.getProxyObject(watch, "/StatusNotifierWatcher")).getInterface(watch);
  await watcher.RegisterStatusNotifierItem("/demo/item");
  assert.deepEqual(await activated.promise, [4, 7]);
  assert.deepEqual(await done.promise, [8, "clicked"]);
  assert.deepEqual(await readdir("/tmp/appmage-session"), ["bus"]);
  async function request(member, value, expected = 0) {
    const reply = Promise.withResolvers();
    const listener = msg => {
      if (msg.interface === "org.freedesktop.portal.Request" && msg.member === "Response" &&
          msg.path.endsWith("/" + member)) reply.resolve(msg);
    };
    bus.on("message", listener);
    try {
      const handle = await bus.call(new dbus.Message({
        destination: "org.freedesktop.portal.Desktop", path: "/org/freedesktop/portal/desktop",
        interface: "org.freedesktop.portal." + (member === "OpenFile" ? "FileChooser" : "OpenURI"),
        member, signature: "ssa{sv}", body: ["", value, { handle_token: new dbus.Variant("s", member) }]
      }));
      const result = await reply.promise;
      assert.equal(result.path, handle.body[0]);
      assert.equal(result.body[0], expected);
      return result.body[1];
    } finally {
      bus.removeListener("message", listener);
    }
  }
  const files = await request("OpenFile", "Select");
  assert.deepEqual(Object.keys(files), ["uris"]);
  assert.deepEqual(files.uris.value, ["file:///files/Documents/hello%20world.txt"]);
  const chosen = new URL(files.uris.value[0]);
  assert.equal(await readFile(chosen, "utf8"), "fixture text");
  await assert.rejects(writeFile(chosen, "changed"), { code: "EROFS" });
  assert.deepEqual(await request("OpenFile", "Cancel", 1), {});
  const opening = request("OpenURI", "https://example.org/");
  if (process.argv[2] === "true") assert.deepEqual(await opening, {});
  else await assert.rejects(opening, /online Box/);
  const wallet = "org.freedesktop.secrets";
  const secret = async (path, type) => (await bus.getProxyObject(wallet, path)).getInterface("org.freedesktop.Secret." + type);
  const service = await secret("/org/freedesktop/secrets", "Service");
  const [, session] = await service.OpenSession("plain", new dbus.Variant("s", ""));
  const collection = await service.ReadAlias("default");
  assert.equal(collection, "/org/freedesktop/secrets/collection/default");
  const keyring = await secret("/org/freedesktop/secrets/aliases/default", "Collection");
  const [item] = await keyring.CreateItem({
    "org.freedesktop.Secret.Item.Label": new dbus.Variant("s", "Fixture"),
    "org.freedesktop.Secret.Item.Attributes": new dbus.Variant("a{ss}", { app: "fixture" })
  }, [session, Buffer.alloc(0), Buffer.from("fixture value"), "text/plain"], true);
  const entry = await secret(item, "Item");
  assert.equal(Buffer.from((await entry.GetSecret(session))[2]).toString(), "fixture value");
  assert.deepEqual((await service.Lock([collection]))[0], [collection]);
  assert.deepEqual(await service.GetSecrets([item], session), {});
  assert.deepEqual((await service.Unlock([collection]))[0], [collection]);
  assert.equal(Buffer.from((await service.GetSecrets([item], session))[item][2]).toString(), "fixture value");
  assert.equal(Buffer.from((await entry.GetSecret(session))[2]).toString(), "fixture value");
  await (await secret(session, "Session")).Close();
  process.stdout.write("actions verified");
} finally {
  bus.disconnect();
}
