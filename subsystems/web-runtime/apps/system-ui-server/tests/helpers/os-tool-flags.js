// What a command's flags give it, on both sides (os-cfg-os-tool-parity.test.js): the same words go through os-cfg's own
// parser (commander) and through the os tool, and what arrives at the command is compared. The commands, their flags
// and the values tried all come from the command definitions.
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { CLI_GROUPS, cliPack } from "../../src/server/ai/commands/cli/index.js";
import { cliInputsOf, commandPath, isPackShape, onAssistant, onCli, optionName, registerCliGroups, rpcFor } from "../../src/server/ai/commands/cli/CliGroup.js";
import { CommandRegistry } from "../../src/server/ai/commands/CommandRegistry.js";

const home = os.homedir();
const parsed = (text) => { try { return JSON.parse(text); } catch { return text; } };
// The Assistant signs its changes itself (`actor`); os-cfg's lines name nobody here.
const plain = (value) => JSON.parse(JSON.stringify(value ?? null, (key, item) => (key === "actor" ? undefined : item)));

/** What reached the command last, before it judged it: a refused line is compared by this. */
let seen = null;
const texts = (value) => (Array.isArray(value) ? value.flat().map(texts).join() : value && typeof value === "object" ? JSON.stringify(value) : String(value));
const note = (input) => { seen = Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined && key !== "actor").map(([key, value]) => [key, texts(value)]).sort()); };
const noted = (schema) => schema && Object.assign(Object.create(schema), { safeParse: (input) => { note(input); return schema.safeParse(input); } });

/** The groups with each command only noting its input: a pack-shape one as checked, a CLI-shape one as its RPC call. */
const noting = CLI_GROUPS.map((group) => ({ ...group, commands: Object.fromEntries(Object.entries(group.commands).map(([name, spec]) => {
  if (!isPackShape(spec)) return [name, { ...spec, viaTool: undefined, ...(spec.params ? { params: (input, ctx) => { note(input); return spec.params(input, ctx); } } : {}) }];
  const { run, cliOptions, ...rest } = spec; // cliOptions: read by os-cfg's own action, never the command's input
  return [name, { ...rest, args: noted(spec.args), to: (input) => ({ rpc: "Noted.input", params: input }) }];
})) }));

const registry = new CommandRegistry();
for (const group of noting) registry.register(cliPack(group));

const answer = (out) => (out.ops ? { method: out.ops[0].args.method, params: plain(out.ops[0].args.params) } : { refused: out.result?.problems || out.result?.error, seen });

/** What the os tool hands the command for a typed line (words quoted as a model quotes them), or for `args` beside it. */
export async function inOsTool(words, args = {}) {
  seen = null;
  const typed = words.map((word) => (/^[\w./:=,@+-]+$/u.test(word) ? word : `"${word.replace(/["\\]/gu, "\\$&")}"`)).join(" ");
  return answer(await registry.resolve({ cmd: typed, args }, { homeDir: home }));
}

let arrived = null;
const actions = Object.fromEntries(CLI_GROUPS.flatMap((group) => Object.entries(group.commands).filter(([, spec]) => spec.surface === "cli-only").map(([name]) => [commandPath(group, name), () => {}])));
const program = new Command();
registerCliGroups(program, noting, {
  cwd: () => home, actions,
  run: (spec, _method, params, _options, _path, { input, group }) => { arrived = { method: rpcFor(group, spec, input), params: plain(params) }; },
  resolve: async (path, input) => { arrived = answer(await registry.resolve({ cmd: path, args: input }, { homeDir: home })); },
});
(function quiet(command) {
  command.exitOverride().configureOutput({ writeErr() {}, writeOut() {} });
  command.commands.forEach(quiet);
}(program));

/** What os-cfg hands the command for the same line. */
export async function inOsCfg(words) {
  arrived = seen = null;
  try { await program.parseAsync(["node", "os-cfg", ...words]); } catch (error) { return { refused: error.message, seen }; }
  // commander keeps the values of the line before; each line starts from none.
  finally { (function clear(command) { command._optionValues = {}; command._optionValueSources = {}; for (const o of command.options) if (o.defaultValue !== undefined || o.negate) command.setOptionValueWithSource(o.attributeName(), o.defaultValue ?? true, "default"); command.commands.forEach(clear); }(program)); }
  return arrived;
}

const SAMPLE = fileURLToPath(import.meta.url); // a file that is there to read
const VALUES = ["word", "3", "1,2,3", "a=1", '{"a":1}', '[{"a":1}]', "2026-12-26T10:00:00Z", "2026-12-26", "on", "a:1", "#112233", "0.5", "0.5,0.5", "0.1,0.1,0.5,0.5", "13:00", "main:1920x1080", "true", "mic", "ana@example.org", "https://example.org/a", "00:11:22:33:44:55"];

function valuesOf(input, spec) {
  if (input.path && input.path !== "none") return [SAMPLE];
  let field = isPackShape(spec) ? (spec.args.shape || spec.args._def.schema.shape)[input.name] : null;
  while (field?._def && (field._def.innerType || field._def.schema || field._def.typeName === "ZodArray")) field = field._def.innerType || field._def.schema || field._def.type;
  const values = input.kind === "json" ? VALUES.filter((v) => /^[[{]/u.test(v)).concat(VALUES) : VALUES;
  const named = (`${input.flag || ""} ${input.description}`.match(/[\w-]+/gu) || []).filter((word) => !word.startsWith("-"));
  return [...new Set([...(field?._def?.values || []), ...values, ...named])];
}

/**
 * Every command that is on both sides, with one line per spelling of each of its flags:
 * [{ path, input, words, named: { words, args } }]; `named` is the same call with the flag's name beside the line.
 */
export async function flagLines() {
  const lines = [];
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    if (!onCli(spec) || !onAssistant(spec)) continue;
    const path = commandPath(group, name);
    const ownOnly = new Set([...(spec.cliOptions || []), ...(spec.options || []).filter((o) => o.assistant === false)].map((o) => optionName(o.flag).name));
    const inputs = cliInputsOf(spec);
    const flags = inputs.filter((i) => i.flag && !ownOnly.has(i.name) && i.name !== "actor");
    const needed = inputs.filter((i) => i.required && !ownOnly.has(i.name));
    const spare = inputs.filter((i) => !i.required && !ownOnly.has(i.name) && i.name !== "actor");
    const long = (i) => `--${optionName(i.flag).long}`, takes = (i) => /[<[]/u.test(i.flag);
    // Values the command takes, found one input at a time: whatever os-cfg refuses least.
    const chosen = new Map(needed.map((i) => [i, valuesOf(i, spec)[0]]));
    const build = (extra = [], without = null) => [...path.split(" "), ...needed.filter((i) => i.positional).map((i) => chosen.get(i)),
      ...needed.filter((i) => !i.positional && i !== without).flatMap((i) => [long(i), ...(takes(i) ? [chosen.get(i)] : [])]), ...extra];
    const accepts = async (words) => !(await inOsCfg(words))?.refused && !(await inOsTool(words)).refused;
    const tryValues = async (list) => {
      for (const i of list) for (const value of valuesOf(i, spec)) {
        const before = chosen.get(i);
        chosen.set(i, value);
        if (await accepts(build())) return true;
        chosen.set(i, before);
      }
      return false;
    };
    // A command may need an input its definition calls optional (a start time, one of two texts): add what makes it run.
    if (!(await accepts(build())) && !(await tryValues(needed))) for (const i of spare) {
      needed.push(i);
      if (await tryValues([i])) break;
      needed.pop();
    }
    for (const input of flags) {
      let value = null;
      if (takes(input)) {
        const values = valuesOf(input, spec);
        for (const tried of values) if (value === null && await accepts(build([long(input), tried], input))) value = tried;
        // No value that both sides take: one that os-cfg takes shows the difference.
        for (const tried of values) if (value === null && !(await inOsCfg(build([long(input), tried], input)))?.refused) value = tried;
        value ??= chosen.get(input) ?? values[0];
      }
      const spellings = input.flag.replace(/[<[].*$/u, "").match(/--?[A-Za-z0-9][\w-]*/gu);
      const written = spellings.flatMap((flag) => (value === null ? [[flag]] : [[flag, value], [flag.startsWith("--") ? `${flag}=${value}` : `${flag}${value}`]]));
      if (/\.\.\./u.test(input.flag)) written.push([spellings.at(-1), value, value]);
      for (const words of written) lines.push({ path, input: input.name, words: build(words, input) });
      const said = value === null ? optionName(input.flag).negate !== true : input.kind === "json" ? parsed(value) : value;
      lines.push({ path, input: input.name, words: build([long(input), ...(value === null ? [] : [value])], input), beside: { words: build([], input), args: { [optionName(input.flag).name]: said } } });
    }
  }
  return lines;
}
