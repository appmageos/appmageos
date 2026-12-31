// What a call really does when it only names a stored record: applying a blueprint makes the machines that are written in it,
// opening a notification runs the action that came with it. The call holds an id, so its own class and inputs say nothing
// about folders, files, addresses or people. Such an operation is judged as the operations its record leads to, each of
// them as if it had been called directly (AgentToolLoop._withStored), on every route: a tool, an RPC, an app command, an
// os-cfg line, a CLI runtime. The record is read where the operation itself reads it, by the service that owns it.
//
// An operation whose record can't be read is outward: what it does is not known.
//
// tests/stored-operations.test.js goes over the catalogue: a method that starts, applies or repeats something named by an
// id is either in STORED or has its reason there.
import { commandsNamed, realOperations } from "./RealOperation.js";
import { osCfgCalls } from "../commands/cli/osCfgCommand.js";
import { DEFAULT_ACTION } from "../../desktop/FreedesktopNotifications.js";

const machinesOfBlueprint = async (params, service) => {
  const machines = await (await service("MachinesService")).blueprintManager.machinesOf(params?.blueprintId, params?.parameters || {}, params?.scope || "user");
  return machines.map((machine) => ({ method: "MachinesComponentRpc.create", params: machine }));
};
const actionOfNotification = async (params, service) => {
  const found = (await service("OSNotificationService")).notifications.filter((item) => String(item.id) === String(params?.id));
  return found.flatMap((item) => (item.actions || []).filter((action) => action.id === DEFAULT_ACTION && action.rpc).map((action) => ({ method: action.rpc, params: action.params || {} })));
};

/** The operations that run what a record says: id -> (its inputs, getService) -> the calls it leads to. */
export const STORED = new Map(Object.entries({
  "rpc:MachinesBlueprintRpc.apply": machinesOfBlueprint,
  "app:org.appmage.Machines:machines.blueprint.deploy": machinesOfBlueprint,
  "rpc:NotificationRpc.open": actionOfNotification,
}));

/**
 * @param {(name: string) => Promise<object>} service  a service of the session, by name
 * @returns {Promise<{ method: string, params: object }[] | null>} what the records named by this call lead to; [] when it
 *   names none; null when a record can't be read
 */
export async function storedOperations(toolName, args, { service }) {
  const calls = [];
  for (const { id, params } of realOperations(toolName, args)) {
    const read = commandsNamed(id, STORED)[0];
    if (!read) continue;
    try { calls.push(...await read(params, service)); } catch { return null; }
  }
  return calls;
}

/** The calls of an os-cfg line that name a stored record, to be judged as the same calls through os_rpc_call. */
export const storedCallsOf = (line) => osCfgCalls(line, (method) => STORED.has(`rpc:${method}`));
