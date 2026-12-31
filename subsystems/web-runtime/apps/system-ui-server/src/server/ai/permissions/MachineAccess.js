// Whether a call opens this computer to a virtual machine or container: the person's folders, USB devices, a device file, this
// computer's own network, or a port that others on the network can reach. Programs in it can then read those files and, over its
// network, send them on for as long as it has them. MachinesComponentRpc.shareFolder and connectUsb are outward for that; making
// a machine, or a blueprint of one, with any of these is the same grant and is judged the same.
import { realOperations } from "./RealOperation.js";

const MACHINES = /^(?:rpc:Machines|app:[^:]*:machines\.)/u;
const some = (item) => (Array.isArray(item) ? item.length > 0 : item !== undefined && item !== null);
/** The inputs that open something, and the values that don't: anything else is asked about. */
export const OPENS = {
  mounts: some, usbDevices: some, devices: some,
  networkMode: (mode) => some(mode) && mode !== "bridge",
  openToNetwork: (open) => some(open) && open !== false
};

const grants = (value) => Boolean(value) && typeof value === "object"
  && Object.entries(value).some(([name, item]) => (Object.hasOwn(OPENS, name) && OPENS[name](item)) || grants(item));

export function givesMachineAccess(toolName, args) {
  return realOperations(toolName, args).some(({ id, params }) => MACHINES.test(String(id)) && grants(params));
}
