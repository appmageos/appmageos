// Every command group, as `os` command packs (CliGroup.js). The same definitions build os-cfg's
// commands, so both run one command set with one set of names. This is the only place a pack is
// made (scripts/check-cli-single-definition.mjs); createCommandRegistry takes no other.
import { markBuiltFromSpec } from "./declaredPaths.js";
import os from "node:os";
import { z } from "zod";
import { definePack } from "../CommandRegistry.js";
import { climbs } from "../../permissions/CommandFolder.js";
import { absolutePath, assistantFlagsOf, commandPath, defined, isPackShape, looksLikePath, methodIdsOf, onAssistant, packCommandsOf, resourceMethodsOf, rpcFor } from "./CliGroup.js";
import { registerResourceKind } from "../../permissions/ResourceScopes.js";
import { assertPlainPath } from "../../permissions/VisibleText.js";
import { checkAgentSelfPath, checkFilePath, touchesSecretStore } from "../../tools/AgentToolExclusions.js";
import { CLI_GROUPS } from "./groups.js";
import { leaveOut } from "./leftOut.js";

export { CLI_GROUPS };

function zodOf(input) {
  const base = {
    number: () => z.number(),
    flag: () => z.boolean(),
    json: () => z.any(),
    list: () => z.array(z.string()),
    text: () => z.string().min(1),
  }[input.type || "text"]();
  const described = input.description ? base.describe(input.description) : base;
  return input.required ? described : described.optional();
}

/**
 * A command's example call when it has none of its own: its required inputs filled from the
 * group's `samples` ({ project: "app-launch" }). Null when an input has no sample (the registry
 * test then asks for an example).
 */
function exampleOf(group, name, inputs) {
  const required = inputs.filter((i) => i.required);
  if (!required.length || required.some((i) => group.samples?.[i.name] === undefined)) return null;
  const word = (v) => (/\s/u.test(String(v)) ? JSON.stringify(String(v)) : String(v));
  const positional = required.filter((i) => i.positional).map((i) => word(group.samples[i.name]));
  const flags = required.filter((i) => !i.positional).map((i) => `--${i.name.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)} ${word(group.samples[i.name])}`);
  return { cmd: [group.namespace, name, ...positional, ...flags].join(" ") };
}

const refuse = (message, code) => { throw Object.assign(new Error(message), { code }); };

/**
 * The file and folder inputs a command declares (path: "read" | "write" | "read-or-key"), made
 * absolute and held to the Assistant's file rules as read_file / write_file are: no block device,
 * never the keyring, never its own settings when written. Returns the input with those values
 * absolute and the paths, by mode, for the profile's file rules.
 */
function declaredPaths(inputs, input, home) {
  const paths = { read: [], write: [] };
  let climbing = false;
  const out = { ...input };
  for (const i of inputs) {
    if (!i.path || i.path === "none" || out[i.name] === undefined || out[i.name] === null || out[i.name] === "") continue;
    const one = (value) => {
      if (typeof value !== "string") refuse(`${i.name} is a path`, "INVALID_ARGS");
      if (i.path === "read-or-key" && !looksLikePath(value)) return value;
      const resolved = absolutePath(assertPlainPath(value), { cwd: home, home });
      climbing ||= climbs(value);
      const blocked = checkFilePath(resolved);
      if (blocked.excluded) refuse(blocked.reason, "EXCLUDED");
      if (touchesSecretStore("read_file", { path: resolved })) refuse("The keyring's files are never read or written by the Assistant.", "SECRET_STORE");
      if (i.path === "write") { const self = checkAgentSelfPath(resolved, home); if (self.excluded) refuse(self.reason, "EXCLUDED"); }
      // A folder written into is checked as writing inside it ("~/.ssh/**" covers "~/.ssh"), as a
      // folder grant is (request_sandbox_access).
      if (i.path === "write") paths.write.push(resolved, `${resolved.replace(/\/+$/u, "")}/…`);
      else paths.read.push(resolved);
      return resolved;
    };
    out[i.name] = Array.isArray(out[i.name]) ? out[i.name].map(one) : one(out[i.name]);
  }
  if (climbing) paths.climbs = true; // as a typed os-cfg line with such a path: no allowance covers it
  return { input: out, paths };
}

/** ctx.path in the os tool: only a path the command declared (and so checked) is read. */
function onlyDeclared(p, paths, home) {
  const resolved = absolutePath(p, { cwd: home, home });
  if (![...paths.read, ...paths.write].includes(resolved)) refuse(`${p} is not one of this command's declared paths`, "UNDECLARED_PATH");
  return resolved;
}

/** A command's declared flags, and the other names of its inputs: its own `aliases`, and a flag's name (`--notify` for notifyAttendees). */
function typedInputs(spec) {
  const { flags, aliases, json } = assistantFlagsOf(spec);
  return { flags, json, aliases: { ...aliases, ...spec.aliases } };
}

/** A CLI group (defineCliGroup) as a command pack for the `os` tool. */
export function cliPack(group) {
  const commands = {};
  for (const [name, { spec, inputs, positional }] of Object.entries(packCommandsOf(group))) {
    // What a flag that is not given stands for, as in os-cfg.
    const defaults = Object.fromEntries(inputs.filter((i) => i.default !== undefined).map((i) => [i.name, i.default]));
    let example, args;
    try { example = exampleOf(group, name, inputs); args = z.object(Object.fromEntries(inputs.filter((i) => i.name !== "actor").map((i) => [i.name, zodOf(i)]))); }
    catch (error) { leaveOut(commandPath(group, name), error); continue; }
    commands[name] = {
      description: spec.description,
      risk: spec.risk,
      rpcs: methodIdsOf(group, spec),
      ...(spec.evidence ? { evidence: spec.evidence } : {}),
      ...(spec.intents ? { intents: spec.intents } : {}),
      ...(spec.examples || example ? { examples: spec.examples || [example] } : {}),
      ...typedInputs(spec),
      ...(spec.quick ? { quick: true } : {}),
      // `actor` (who made the change, in the audit trail) is never the model's to choose: the
      // Assistant signs as itself, as projects write does (assistant:<thread>).
      args,
      positional,
      // Sync when params is: a command's backing RPC is found by building its call (never
      // running it) from its examples, which an async builder cannot answer.
      to: (input, ctx = {}) => {
        const home = ctx.homeDir || os.homedir();
        // A wrong input (captions with no --style) is the command's answer, as a refused call, not a crash.
        // A file the command reads that is not there is not found (not a crash).
        const refused = (error) => ({ result: { ok: false, code: error.code === "ENOENT" ? "NOT_FOUND" : error.code || "INVALID_ARGS", error: `${group.namespace} ${name}: ${error.message}`, hint: `${group.namespace} ${name} --help lists its inputs.` } });
        let built, paths;
        try {
          ({ input, paths } = declaredPaths(inputs, { ...defaults, ...defined(input) }, home));
          if (inputs.some((i) => i.name === "actor")) input = { ...input, actor: `assistant:${ctx.threadId || "assistant"}` };
          built = spec.params(input, { path: (p) => onlyDeclared(p, paths, home) });
        } catch (error) { return refused(error); }
        // The paths travel with the call: the profile's file rules decide them (matchRules).
        const withPaths = paths.read.length || paths.write.length ? { paths } : {};
        // viaTool: the Assistant's own guarded tool runs it (automate run: the plan-bound approval).
        const viaTool = (params) => { const t = spec.viaTool(params, input); return { ...t, args: { ...t.args, ...withPaths } }; };
        const op = (params) => (spec.viaTool ? viaTool(params) : { rpc: rpcFor(group, spec, input), params: markBuiltFromSpec(params), ...withPaths });
        return typeof built?.then === "function" ? built.then(op, refused) : op(built);
      },
    };
  }
  // Pack-shape commands are already in the registry's form; only the surface marks come off.
  for (const [name, spec] of Object.entries(group.commands)) {
    if (!isPackShape(spec) || !onAssistant(spec)) continue;
    const { surface, reason, allowance, cliAliases, noJson, cliOptions, flags, sameAction, ...command } = spec;
    commands[name] = { ...command, ...typedInputs(spec) };
  }
  return { ...definePack({ namespace: group.namespace, description: group.description, docs: group.docs,
    ...(group.catalogue !== undefined ? { catalogue: group.catalogue } : {}), ...(group.reference ? { reference: group.reference } : {}), commands }), __fromCliGroup: true };
}

export const CLI_PACKS = CLI_GROUPS.map(cliPack).filter((pack) => Object.keys(pack.commands).length);

// The things a group's commands change, for one up-front approval per created resource.
for (const group of CLI_GROUPS) { const r = resourceMethodsOf(group); if (r) registerResourceKind(r); }
