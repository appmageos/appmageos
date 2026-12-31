// What a kind of machine can't have is refused with a sentence before anything is made or kept. It used to be left out in
// silence, or the engine refused the whole machine with a message of its own. The sentences are translation keys.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const some = (list) => Array.isArray(list) && list.length > 0;

/** DATA is what a new machine is asked to have, as ComponentManager.createComponent takes it. */
export function assertGiven({ runtimeType, ports, devices, networkMode, usbDevices }) {
  if (runtimeType === "incus-vm" && some(ports)) refuse("VM_NO_PORTS", "A port of this computer can't be passed on to a virtual machine. This computer reaches its programs at the machine's own address, which you see on its page once it runs.");
  const app = runtimeType === "podman-container";
  if (!app && (some(devices) || (networkMode && networkMode !== "bridge"))) refuse("APP_CONTAINER_ONLY", "Only an app container can use a device file or this computer's own network.");
  if (app && some(usbDevices)) refuse("USB_NOT_IN_APP_CONTAINER", "An app container can't have a USB device connected. Give it the device's file instead, such as /dev/ttyUSB0.");
}

/** A blueprint keeps no access to this computer: whoever makes the machine from it decides. COMPONENTS as they were given. */
export function assertNoAccess(components) {
  for (const { mounts, usbDevices, devices, networkMode, ports } of components || []) {
    if (some(mounts) || some(usbDevices) || some(devices) || (networkMode && networkMode !== "bridge") || (some(ports) && ports.some(port => port?.openToNetwork))) {
      refuse("BLUEPRINT_NO_ACCESS", "A blueprint can't hold folders, devices, this computer's own network or ports that are open to the network. Give them to the machine you make from it.");
    }
  }
}
