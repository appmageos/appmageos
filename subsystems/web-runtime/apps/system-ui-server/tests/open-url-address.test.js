import test from "node:test";
import assert from "node:assert/strict";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

function registry(saved = {}) {
  const launched = [], launches = [];
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.configuration = { getSettings: async () => saved };
  service.getApps = async () => [
    { id: "org.appmage.Browser", mimeTypes: ["x-scheme-handler/https", "x-scheme-handler/http"] },
    { id: "org.appmage.Mail", mimeTypes: ["message/rfc822", "x-scheme-handler/mailto"] },
    { id: "org.appmage.Phone", mimeTypes: ["x-scheme-handler/tel", "x-scheme-handler/sip", "x-scheme-handler/sips"] },
    { id: "org.appmage.Chat", mimeTypes: ["x-scheme-handler/whatsapp"] },
    { id: "steam", mimeTypes: ["x-scheme-handler/steam", "x-scheme-handler/whatsapp"] }, { id: "thunderbird", mimeTypes: ["x-scheme-handler/mailto"] }
  ];
  service.savedAssociations = async () => saved;
  service.queryXdgMimeDefault = async () => { throw new Error("No app registered"); };
  service.launchApp = async (id, options) => { launched.push(options.url); launches.push({ id, options }); return { success: true }; };
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, error() {} } });
  return { service, launched, launches };
}

test("openUrl opens websites, a developer's own server and other apps' schemes", async () => {
  const { service, launched } = registry();
  const urls = ["https://example.org/", "http://localhost:3000/", "http://192.168.1.4:7070/", "steam://run/1"];
  for (const url of urls) await service.openUrl(url);
  assert.deepEqual(launched, urls);
});

test("openUrl refuses the system's own pages, script and inline documents", async () => {
  const { service, launched } = registry();
  for (const url of ["http://localhost:7070/settings", "http://LOCALHOST.:7070/", "http://127.1:7070/", "http://0:7070/", "http://[::1]:7070/", "http://[::ffff:127.0.0.1]:7070/",
    "http://experience.localhost:7070/", "javascript:alert(1)", "data:text/html,x", "blob:http://localhost:7070/1", "view-source:http://localhost:7070/"]) {
    await assert.rejects(service.openUrl(url), { code: "INVALID_INPUT" }, url);
  }
  assert.deepEqual(launched, []);
});

test("a link of another app opens in that app, never in the Browser, also when a web default is saved", async () => {
  for (const saved of [{}, { "x-scheme-handler/https": "org.appmage.Browser" }]) {
    const { service, launches } = registry(saved);
    await service.openUrl("mailto:ada%40example.org?bcc=b@example.org&subject=Hi&attach=/etc/passwd");
    await service.openUrl("tel:+1-555-0100;ext=1");
    await service.openUrl("sip:ada@example.org");
    await service.openUrl("steam://run/1");
    assert.deepEqual(launches.map(({ id }) => id), ["org.appmage.Mail", "org.appmage.Phone", "org.appmage.Phone", "steam"]);
    const { linkId, ...mail } = launches[0].options.mail;
    assert.ok(linkId);
    assert.deepEqual(mail, { to: ["ada@example.org"], cc: [], bcc: ["b@example.org"], subject: "Hi", body: "" });
    assert.equal(launches[0].options.url, "mailto:ada%40example.org?bcc=b%40example.org&subject=Hi");
    assert.equal(launches[0].options.startupIntent, undefined, "the open Mail window is used, not a second one");
    assert.equal(launches[1].options.url, "tel:+15550100");
  }
});

test("a WhatsApp link reaches Chat as a number and a text; one Chat can't open is refused, another app gets it whole", async () => {
  const { service, launches } = registry();
  await service.openUrl("whatsapp://send?phone=15550100123&text=Hi&attach=/etc/passwd");
  const { linkId, ...chat } = launches[0].options.chat;
  assert.deepEqual([launches[0].id, chat, Boolean(linkId), launches[0].options.url], ["org.appmage.Chat", { phone: "+15550100123", text: "Hi" }, true, undefined]);
  await assert.rejects(service.openUrl("whatsapp://chat?code=abc"), { code: "INVALID_INPUT" });
  assert.equal(launches.length, 1);
  const other = registry({ "x-scheme-handler/whatsapp": "steam" });
  await other.service.openUrl("whatsapp://chat?code=abc");
  assert.deepEqual([other.launches[0].id, other.launches[0].options.url], ["steam", "whatsapp://chat?code=abc"]);
});

test("an old choice of Chat for Telegram or Signal links is ignored; an app that opens them gets them", async () => {
  const { service, launches } = registry({ "x-scheme-handler/tg": "org.appmage.Chat", "x-scheme-handler/signal": "org.appmage.Chat" });
  await assert.rejects(service.openUrl("signal://call/1"), { code: "NO_LINK_HANDLER" });
  const apps = await service.getApps();
  service.getApps = async () => [...apps, { id: "telegram", mimeTypes: ["x-scheme-handler/tg"] }];
  await service.openUrl("tg://resolve?domain=x");
  assert.deepEqual(launches.map(({ id }) => id), ["telegram"]);
});

test("the person's saved mail app gets the link; a link no app opens says so and opens nothing", async () => {
  const saved = registry({ "x-scheme-handler/mailto": "thunderbird" });
  await saved.service.openUrl("mailto:ada@example.org");
  assert.equal(saved.launches[0].id, "thunderbird");
  const { service, launched } = registry();
  await assert.rejects(service.openUrl("unknown-app://x"), { code: "NO_LINK_HANDLER" });
  await assert.rejects(service.openUrl("tel:javascript:alert(1)"), { code: "INVALID_INPUT" });
  assert.deepEqual(launched, []);
});

test("a native app gets the link as one quoted argument, whatever is in it", async () => {
  const commands = [];
  const { service } = registry();
  delete service.launchApp;
  service.processService = { launchUserCommand: async (command) => { commands.push(command); return { success: true }; } };
  service.launchedNativeApps = new Map();
  service.getApps = async () => [{ id: "steam", launchMode: "native", command: "steam", rawCommand: "steam %U --end", mimeTypes: ["x-scheme-handler/steam"] }];
  await service.openUrl("steam://x/$'$(id)'");
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0], ["steam", "steam://x/$'$(id)'", "--end"]);
});
