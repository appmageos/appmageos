// One action, one risk. The same action can be reached as an os command, an app command and an RPC method;
// each of them declares what it is, and the person is asked by that. When two of them differ, one way asks and the other does not.
//
// What ends in the same action is read from the code: a command names its RPC method, an app command's handler
// is followed through the app's own client files to the RPC methods it reaches.
//
// Not compared: a method whose name is put together at run time (machines.component.*: `MachinesComponentRpc.${method}`),
// and what is behind a function named like bringing the screen up to date (VIEW). `node scripts/generate-agent-catalogue.mjs
// --unfollowed` names the commands without a method and the skipped functions that reach a method which changes something.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

/**
 * Bringing the screen up to date is not the action: what is drawn offers its own controls, what is loaded is only shown.
 * Only words no action is named with, or a part of the screen after them (updateMenu): "updateContact" and "cancelEvent" are followed.
 */
const VIEW = /^_?(?:render|redraw|draw|mount|refresh|reload|reconcile|load|wire)(?:$|[A-Z])|^_?(?:update|show|sync)(?:[A-Z]\w*)?(?:Menu|Workspace|Details|Properties|State)$/u;

/** What a canvas can do, by the names an app may also use for its own. */
const CANVAS = /^(?:save|restore|clip|fill|stroke|scale|rotate|translate|transform|reset)$/u;

const RPC_ID = /^[A-Z]\w*Rpc\.\w+$/u;

const isFunction = (node) => /^(ArrowFunctionExpression|FunctionExpression|ObjectMethod)$/u.test(node?.type ?? "");
/** A function that waits for the person's click or key (onclick = ..., { onClick: ... }, addEventListener): it is not run by the one that sets it. */
const waits = (node) => (node.type === "AssignmentExpression" && isFunction(node.right) && /^on/iu.test(nameOf(member(node.left)?.property) ?? ""))
  || (["ObjectProperty", "ObjectMethod"].includes(node.type) && /^on[A-Z]/iu.test(nameOf(node.key) ?? ""))
  || (/^(Optional)?CallExpression$/u.test(node.type) && nameOf(member(node.callee)?.property) === "addEventListener");

/** Every node of a syntax tree, functions inside it included, those that wait for the person not (`all`: those too). */
function* nodes(node, all = false) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const item of node) yield* nodes(item, all); return; }
  if (typeof node.type !== "string" || (!all && waits(node))) return;
  yield node;
  for (const [key, value] of Object.entries(node)) if (value && typeof value === "object" && !["loc", "leadingComments", "trailingComments", "innerComments", "extra"].includes(key)) yield* nodes(value, all);
}
const nameOf = (node) => node?.name ?? node?.value ?? node?.id?.name;
const isThis = (node) => node?.type === "ThisExpression";
const member = (node) => (["MemberExpression", "OptionalMemberExpression"].includes(node?.type) && !node.computed ? node : null);

async function clientFiles(dir) {
  const out = [];
  for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (/^(vendors?|node_modules|tests?)$/u.test(item.name)) continue;
    const file = path.join(dir, item.name);
    if (item.isDirectory()) out.push(...await clientFiles(file));
    else if (/\.m?js$/u.test(item.name) && !/\.(test|generated)\./u.test(item.name)) out.push(file);
  }
  return out;
}

/** The functions of an app's client files: what each one calls, and which RPC methods it names. */
export async function readClient(root, dir) {
  const { parse } = createRequire(path.join(root, "subsystems/web-runtime/apps/system-ui-server/package.json"))("@babel/parser");
  const classes = new Map(), functions = new Map(), commands = new Map(), holds = new Map(), given = new Map();
  for (const file of await clientFiles(dir)) {
    const ast = parse(await readFile(file, "utf8"), { sourceType: "module" });
    for (const node of nodes(ast.program, true)) {
      if (node.type === "FunctionDeclaration" && node.id) functions.set(node.id.name, node);
      if (node.type === "VariableDeclarator" && /^(ArrowFunctionExpression|FunctionExpression)$/u.test(node.init?.type ?? "") && node.id.type === "Identifier") functions.set(node.id.name, node.init);
      // new ScannerModel({ delegate: { onScan: () => this.rpc(...) } }): what an object is given to call; followed where it is called.
      if (node.type === "NewExpression") for (const inside of nodes(node.arguments, true)) {
        const made = inside.type === "ObjectMethod" ? inside : inside.type === "ObjectProperty" && isFunction(inside.value) ? inside.value : null;
        const name = made && nameOf(inside.key);
        if (name && /^on[A-Z]/u.test(name)) given.set(name, [...(given.get(name) ?? []), made]);
      }
      // this.model = new ContactsModel(...): what a field holds.
      const field = node.type === "AssignmentExpression" ? member(node.left)?.property?.name : /^Class(Private)?Property$/u.test(node.type) ? nameOf(node.key) : null;
      const value = node.type === "AssignmentExpression" ? node.right : node.value;
      if (field && value) for (const made of nodes(value)) if (made.type === "NewExpression" && nameOf(made.callee)) { if (!holds.has(field)) holds.set(field, new Set()); holds.get(field).add(nameOf(made.callee)); break; }
      if (!/^Class(Declaration|Expression)$/u.test(node.type)) continue;
      const methods = new Map();
      for (const part of node.body.body) {
        const name = nameOf(part.key) ?? nameOf(part.key?.id);
        if (/Method$/u.test(part.type)) methods.set(name, part);
        else if (part.value) {
          methods.set(name, part.value);
          if (part.value.type === "CallExpression" && nameOf(part.value.callee) === "command") {
            const id = part.value.arguments[0]?.properties?.find((item) => nameOf(item.key) === "id")?.value;
            const handler = part.value.arguments[1];
            if (id?.type === "StringLiteral" && handler) commands.set(id.value, { file, handler, cls: node.id?.name ?? file });
            methods.set(name, handler ?? part.value);
          }
        }
      }
      classes.set(node.id?.name ?? file, { methods, parent: nameOf(node.superClass) });
    }
  }
  return { classes, functions, commands, holds, given };
}

/** The RPC methods a command's handler reaches, each with the way to it. `skipped` collects what VIEW leaves out: name -> function. */
export function reachedBy(client, id, skipped = null) {
  const start = client.commands.get(id);
  return start ? follow(client, { node: start.handler, cls: start.cls, way: [] }, skipped) : null;
}

/** The RPC names and calls in a function. Many commands lead through the same functions, so each is walked once. */
const parts = new WeakMap();
function partsOf(node) {
  if (!parts.has(node)) parts.set(node, [...nodes(node)].filter((part) => (part.type === "StringLiteral" && RPC_ID.test(part.value)) || /^(Optional)?CallExpression$/u.test(part.type)));
  return parts.get(node);
}

function follow(client, start, skipped = null) {
  const { classes, functions, holds, given } = client;
  const found = new Map(), seen = new Set();
  const methodIn = (cls, name) => { for (let c = classes.get(cls), n = cls; c; n = c.parent, c = classes.get(n)) if (c.methods.has(name)) return { cls: n, node: c.methods.get(name) }; return null; };
  const queue = [start];
  while (queue.length) {
    const { node, cls, way } = queue.shift();
    if (seen.has(node)) continue;
    seen.add(node);
    for (const part of partsOf(node)) {
      if (part.type === "StringLiteral" && RPC_ID.test(part.value) && !found.has(part.value)) found.set(part.value, way);
      if (!/^(Optional)?CallExpression$/u.test(part.type)) continue;
      const to = member(part.callee), name = to ? nameOf(to.property) : nameOf(part.callee);
      let next = null;
      for (const made of given.get(name) ?? []) queue.push({ node: made, cls: start.cls, way: [...way, name] });
      if (!to) { if (functions.has(name)) next = { cls, node: functions.get(name) }; }
      else if (isThis(to.object) || to.object.type === "Super") next = methodIn(cls, name);
      // A canvas has methods of its own (ctx.restore()), named like an app's.
      else if (CANVAS.test(name) && /(?:ctx|context|2d)$/iu.test(member(to.object)?.property?.name ?? nameOf(to.object) ?? "")) continue;
      else {
        const field = member(to.object)?.property?.name ?? nameOf(to.object);
        const held = [...(holds.get(field) ?? [])].map((c) => methodIn(c, name)).filter(Boolean);
        next = held[0] ?? null;
        if (!VIEW.test(name)) for (const more of held.slice(1)) queue.push({ ...more, way: [...way, name] });
        if (!next && !["push", "then", "catch", "finally", "map", "filter", "find", "get", "set", "add", "delete", "has", "forEach", "slice", "join", "remove", "close", "toString", "update", "clear", "focus", "reset", "render"].includes(name)) {
          const all = [...classes].filter(([, c]) => c.methods.has(name));
          if (all.length === 1) next = { cls: all[0][0], node: all[0][1].methods.get(name) };
        }
      }
      if (next && !VIEW.test(name)) queue.push({ ...next, way: [...way, name] });
      else if (next) skipped?.set(name, next);
    }
  }
  return found;
}

const ORDER = ["read", "local-write", "outward", "destructive", "privileged"];
const above = (a, b) => ORDER.indexOf(a) > ORDER.indexOf(b);
/** Bringing a window to the front or opening an app is how a command shows its result, not what it does. */
const WINDOW = /^DesktopWindowRpc\.|^DesktopAppRegistryRpc\.launchApp$/u;

/** How an operation is asked about: its class, and what is asked about whatever the class. */
const words = ({ risk, everyday, sensitive, runsCode, localWhen, asksPerson }) => [risk, asksPerson && "asks a person", everyday && "everyday", sensitive && "sensitive", runsCode && "runsCode", localWhen && `local when ${JSON.stringify(localWhen)}`].filter(Boolean).join(", ");

/**
 * What differs between one command and the RPC methods it ends in, as problems to print.
 *
 *   - the command is never less than the strongest method it reaches, nor asked about less strictly;
 *   - when it ends in one method only (or one change among reads), that method is not less than the command either: it is
 *     the same action, open to the Assistant directly. (A method closed to it, `agent: false`, is no second way.)
 *
 * A difference that is right is explained where the command is defined: `sameAction: { "ChatRpc.saveDraft": "why" }`. A reason
 * for a method that isn't reached or doesn't differ is a problem too, so none outlives its cause.
 *
 * @param {{ id: string, risk: string, everyday?: boolean, sensitive?: boolean, runsCode?: boolean, agent?: boolean, os?: boolean, sameAction?: Record<string, string> }} command
 * @param {Array<{ id: string, risk: string, everyday?: boolean, sensitive?: boolean, runsCode?: boolean, closed?: boolean }>} methods
 */
export function differences(command, methods) {
  const reasons = command.sameAction || {}, used = new Set(), out = [];
  const report = (method, what) => {
    used.add(method.id);
    if (typeof reasons[method.id] !== "string" || reasons[method.id].trim().length < 20) out.push(`${command.id} [${words(command)}] ends in ${method.id} [${words(method)}]: ${what}`);
  };
  const reached = methods.filter((method) => !WINDOW.test(method.id));
  const changes = reached.filter((item) => item.risk !== "read");
  for (const method of reached) {
    // No reason excuses this one, except for a method that asks only with some inputs, which the command may never give.
    if (method.asksPerson && !command.asksPerson && command.agent !== false && !(method.asksPersonWhen && /never passes/iu.test(reasons[method.id] ?? ""))) out.push(`${command.id} ends in ${method.id}, which asks a person each time: declare asksPerson: true on the command${method.asksPersonWhen ? `, or say in its sameAction that it never passes the inputs that ask` : ""}`);
    if (above(method.risk, command.risk)) report(method, "the command is the lower one");
    else if ((method.sensitive && !command.sensitive) || (method.runsCode && !command.runsCode)) report(method, "only the method always asks the person");
    else if (command.everyday && method.risk === "local-write" && !method.everyday) report(method, "only the method asks");
    else if (command.localWhen && method.risk === "outward" && !method.localWhen) report(method, "only the method always asks");
  }
  // An app command that only reads can still change what its window shows; an os command does nothing but its call.
  const [method, ...others] = changes.length || !command.os ? changes : reached;
  if (method && !others.length && !method.closed && command.agent !== false) {
    if (above(command.risk, method.risk)) report(method, "the method is the lower one");
    else if (method.everyday && command.risk === "local-write" && !command.everyday) report(method, "only the command asks");
    else if (!command.os && method.localWhen && command.risk === "outward" && !command.localWhen) report(method, "only the command always asks");
  }
  for (const id of Object.keys(reasons)) if (!used.has(id)) out.push(`${command.id}: sameAction names ${id}, which it doesn't reach or which doesn't differ; take it out`);
  return out;
}

/**
 * Every command of an app or of os-cfg that is asked about differently from the RPC methods it ends in (`problems`), and the
 * app commands that change something and end in no method that could be read (`unfollowed`): most only change their own
 * window; one that calls a method by a name put together at run time is not compared. `hidden`: what VIEW skips and changes something.
 */
export async function sameActionProblems(root, { entries, apps, rpcMethods, cli, groups, methodsOf, blocked = () => false }) {
  const entry = new Map(entries.map((item) => [item.id, item]));
  const rpc = new Map(rpcMethods.map((method) => [method.id, { id: method.id, risk: method.risk, everyday: method.everyday, sensitive: method.sensitive,
    runsCode: method.runsCode, localWhen: method.localWhen, asksPerson: Boolean(method.asksPerson), asksPersonWhen: method.asksPersonWhen, closed: method.agent === false || blocked(method.id) }]));
  const known = (ids) => [...ids].map((id) => rpc.get(id)).filter(Boolean);
  const problems = [], unfollowed = [], hidden = [], clients = new Map();
  for (const app of apps) for (const command of app.commands || []) {
    if (command.kind !== "feature-command") continue;
    const dir = path.join(root, command.source.split("/src/client/")[0], "src/client");
    if (!clients.has(dir)) clients.set(dir, await readClient(root, dir));
    const skipped = new Map();
    const reached = reachedBy(clients.get(dir), command.id, skipped);
    if (!reached) { problems.push(`app:${app.id}:${command.id}: its handler could not be read`); continue; }
    const { risk, everyday, runsCode } = entry.get(`app:${app.id}:${command.id}`);
    if (!reached.size && risk !== "read") unfollowed.push(command.id);
    for (const [name, at] of skipped) {
      const changing = known(follow(clients.get(dir), { ...at, way: [name] }).keys()).filter((method) => method.risk !== "read" && !reached.has(method.id) && !WINDOW.test(method.id));
      if (changing.length) hidden.push(`${command.id} > ${name}: ${changing.map((method) => method.id).join(", ")}`);
    }
    // A command only the person can press asks nobody else.
    problems.push(...differences({ id: `app:${app.id}:${command.id}`, risk, everyday, runsCode, asksPerson: command.asksPerson === true, localWhen: command.localWhen, sameAction: command.sameAction,
      agent: command.agent !== false && command.humanOnly !== true }, known(reached.keys())));
  }
  const shown = new Map(cli.map((command) => [command.path, command]));
  for (const group of groups) for (const [name, spec] of Object.entries(group.commands)) {
    const commandPath = [group.namespace, name].filter(Boolean).join(" ");
    const risk = shown.get(commandPath)?.risk ?? spec.risk;
    if (!risk) continue;
    // Each call it makes is judged as that RPC when it runs, everyday or not: the command's class is what help, plans and workflows show.
    problems.push(...differences({ id: `os ${commandPath}`, risk, os: true, sensitive: true, runsCode: true, asksPerson: true, sameAction: spec.sameAction },
      known(new Set(methodsOf(group, spec))).map(({ everyday: _everyday, ...method }) => method)));
  }
  return { problems, unfollowed, hidden };
}

/** Putting software on the computer, or trusting where software comes from. */
const INSTALLS = /^(?:re)?install(?:$|[A-Z])|^(?:add|allow|trust)\w*(?:Source|Repository|Publisher)$/u;

/**
 * RPC methods that install software or trust a source of it and would run without a question in some profile. Their name says
 * only "a local change", so they declare what they are. A method only the person's own page can call asks nobody.
 */
export function installProblems(rpcMethods, blocked = () => false) {
  return rpcMethods
    .filter((method) => INSTALLS.test(method.id.split(".")[1]) && method.agent !== false && !blocked(method.id) && !above(method.risk, "local-write"))
    .map((method) => `${method.id} [${method.risk}]: installs software or trusts a source of it; declare risk "outward" or higher`);
}
