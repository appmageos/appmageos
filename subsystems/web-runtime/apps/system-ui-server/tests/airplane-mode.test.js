// Airplane mode (project/docs/user/desktop/quick-settings.md): on only while no radio is on.
import test from "node:test";
import assert from "node:assert/strict";
import SystemRpc from "../src/server/rpc/SystemRpc.js";

function setUp() {
  const radios = { wifi: true, bluetooth: true };
  let saved = {};
  const services = {
    OSConfigurationService: { helpers: {}, getSettings: async () => structuredClone(saved), saveSettings: async (_name, settings) => { saved = structuredClone(settings); } },
    OSProcessService: { buildUserCommand: () => ({ file: "true", args: [], env: {} }) },
    NetworkService: { getWifiStatus: async () => ({ enabled: radios.wifi }), setWifiPower: async ({ enabled }) => { radios.wifi = enabled; return { success: true }; } },
    BluetoothService: { getBluetoothStatus: async () => ({ enabled: radios.bluetooth }), setBluetoothPower: async ({ enabled }) => { radios.bluetooth = enabled; return { success: true }; } },
  };
  const rpc = Object.create(SystemRpc.prototype);
  Object.defineProperties(rpc, { appServer: { value: { getService: async (name) => services[name] } }, log: { value: { warn() {}, info() {} } } });
  return { rpc, radios, read: async () => { const { airplane, wifi, bluetooth } = await rpc._readSystemControls(); return { airplane, wifi, bluetooth }; } };
}

for (const radio of ["wifi", "bluetooth"]) test(`switching ${radio} on ends airplane mode, and switching it off again doesn't bring it back`, async () => {
  const { rpc, read } = setUp();
  await rpc.setSystemControl({ type: "airplane", value: true });
  assert.deepEqual(await read(), { airplane: true, wifi: false, bluetooth: false });
  await rpc.setSystemControl({ type: radio, value: true });
  assert.equal((await read()).airplane, false);
  await rpc.setSystemControl({ type: radio, value: false });
  assert.equal((await read()).airplane, false);
});

test("a radio switched on outside Quick Settings shows airplane mode as off", async () => {
  const { rpc, radios, read } = setUp();
  await rpc.setSystemControl({ type: "airplane", value: true });
  radios.wifi = true;
  assert.equal((await read()).airplane, false);
});

for (const [radio, method] of [["wifi", "setWifiPower"], ["bluetooth", "setBluetoothPower"]]) test(`${radio} switched on in Settings ends airplane mode for good`, async () => {
  const { rpc, radios, read } = setUp();
  await rpc.setSystemControl({ type: "airplane", value: true });
  await rpc[method]({ enabled: true });
  assert.equal((await read()).airplane, false);
  radios[radio] = false;
  assert.equal((await read()).airplane, false, "off again: airplane mode does not come back");
});
