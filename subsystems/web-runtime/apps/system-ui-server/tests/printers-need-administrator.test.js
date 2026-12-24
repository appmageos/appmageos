// The printers of a computer are everyone's: adding, removing or pausing one, or changing someone else's job,
// needs an administrator's approval and goes to Root1. Printing, one's own jobs and one's own default don't.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import SystemRpc from "../src/server/rpc/SystemRpc.js";

const ME = os.userInfo().username;

function rpcWith({ root = async () => ({ ok: true }) } = {}) {
  const asked = [], programs = [];
  const services = {
    OSElevationService: { verifyElevationToken: (token, { scopes }) => token === "OPEN" && scopes.includes("settings.system") },
    Root1ClientService: { run: async (args) => { asked.push(args); return root(args); } },
  };
  const rpc = Object.assign(Object.create(SystemRpc.prototype), {
    appServer: { getService: async (name) => services[name] },
    _execFile: async (program, args) => {
      programs.push([program, ...args]);
      return program === "lpstat" && args[1] === "not-completed" ? `office-1 ${ME} 10 Mon\noffice-2 somebody 10 Mon\n` : "";
    },
  });
  Object.defineProperty(rpc, "log", { value: { warn() {} } });
  return { rpc, asked, programs };
}

const CHANGES = [
  ["addPrinter", { name: "office", uri: "ipp://p/ipp" }, { action: "add", name: "office", uri: "ipp://p/ipp" }],
  ["removePrinter", { name: "office" }, { action: "remove", name: "office" }],
  ["setPrinterPaused", { printer: "office", paused: true }, { action: "pause", name: "office" }],
  ["setPrinterPaused", { printer: "office", paused: false }, { action: "resume", name: "office" }],
  ["cancelPrintJob", { id: "office-2" }, { action: "cancel-job", job: "office-2" }],
  ["retryPrintJob", { id: "office-2" }, { action: "restart-job", job: "office-2" }],
];

for (const [method, params, request] of CHANGES) {
  test(`${method} (${request.action}) needs an administrator and is done by Root1`, async () => {
    const { rpc, asked, programs } = rpcWith();
    for (const context of [undefined, {}, { elevationToken: "CLOSED" }]) {
      await assert.rejects(rpc[method](params, context), { code: "ADMIN_REQUIRED" });
    }
    assert.deepEqual(asked, []);
    assert.equal((await rpc[method](params, { elevationToken: "OPEN" })).success, true);
    assert.deepEqual(asked.map(([verb, payload]) => [verb, JSON.parse(payload)]), [["printer-manage", request]]);
    assert.deepEqual(programs.filter(([program]) => program !== "lpstat"), [], "nothing runs with the person's own rights");
  });
}

test("one's own default printer, own jobs and printing ask nobody", async () => {
  const { rpc, asked, programs } = rpcWith();
  await rpc.setDefaultPrinter({ name: "office" });
  await rpc.cancelPrintJob({ id: "office-1" });
  await rpc.retryPrintJob({ id: "office-1" });
  await rpc.printTestPage({ name: "office" });
  assert.deepEqual(asked, []);
  assert.deepEqual(programs.filter(([program]) => program !== "lpstat").map((call) => call.slice(0, 3)),
    [["lpoptions", "-d", "office"], ["cancel", "office-1"], ["lp", "-i", "office-1"], ["lp", "-d", "office"]]);
});

test("a failed change is said without the printing system's own words", async () => {
  const { rpc } = rpcWith({ root: async () => { throw new Error("Printer operation failed: lpadmin: Bad device-uri"); } });
  await assert.rejects(rpc.addPrinter({ name: "a", uri: "ipp://p" }, { elevationToken: "OPEN" }), (error) => error.code === "PRINTER_CHANGE_FAILED" && !/lpadmin/u.test(error.message));
});

test("an approval that ended meanwhile asks again", async () => {
  const { rpc } = rpcWith({ root: async () => { throw new Error("Printer operation failed: Administrator authentication is required."); } });
  await assert.rejects(rpc.removePrinter({ name: "a" }, { elevationToken: "OPEN" }), { code: "ADMIN_REQUIRED" });
});
