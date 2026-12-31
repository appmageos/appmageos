/** The USB devices plugged into this computer: [{ id: "046d:c52b", name }]. ASK is an rpc() function. */
export async function hostUsbDevices(ask) {
  const inventory = await ask("SystemRpc.getHardwareInventory", {});
  const devices = (inventory?.usb || []).map(item => /ID\s+([0-9a-f]{4}:[0-9a-f]{4})\s*(.*)/iu.exec(item.description || "")).filter(Boolean)
    .map(([, id, name]) => ({ id: id.toLowerCase(), name: name.trim() || id })).filter(device => !/root hub/iu.test(device.name));
  return [...new Map(devices.map(device => [device.id, device])).values()];
}
