// Everything about a workflow is checked before it is stored, so an agent cannot save one
// that would fail later at 3 a.m.: its shape, each command and its arguments, every template
// reference, every condition, that loops and waits are bounded, unique ids and unreachable steps.
// It also lists the approvals the workflow needs, and the kinds of the person's own things it reads. Errors name the step, the field and what was
// expected, so the model can fix them.
//
// Commands are looked up through `commandInfo(cmd)` (from the session: the command packs, the
// catalogue and the live RPC schemas), so this module is pure and testable.
import {
  STEP_KINDS, STEP_KEYS, RESULT_KINDS, STEP_FIELDS, ROOTS, RUN_FIELDS, LIMITS, MAX_DEPTH, MAX_STATIC_STEPS,
  ID_PATTERN, TOP_KEYS, atOf, digestOf,
} from "./WorkflowFormat.js";
import { refsIn, parsePath, getPath, hasTemplate, resolveTemplates } from "./WorkflowTemplates.js";
import { checkCondition } from "./WorkflowConditions.js";
import { checkSchedule } from "./WorkflowSchedule.js";

const EXAMPLE = {
  do: '{"id": "move", "do": "files move", "args": {"from": "{{event.file.path}}", "to": "~/Documents/"}}',
  if: '{"if": {"field": "steps.kind.answer", "equals": "yes"}, "then": [...], "else": [...]}',
  switch: '{"switch": "{{event.account}}", "cases": {"work": [...]}, "default": [...]}',
  each: '{"id": "each-file", "each": "{{steps.list.result.items}}", "max": 50, "steps": [...]}',
  repeat: '{"repeat": {"until": {"field": "steps.check.result.done", "equals": true}, "max": 10, "delayMs": 60000}, "steps": [...]}',
  wait: '{"wait": {"ms": 60000}} or {"wait": {"until": "2026-12-07T09:00:00Z"}}',
  set: '{"set": {"count": "{{steps.list.result.total}}"}}',
  ask: '{"id": "ok", "ask": "File this invoice?", "options": ["yes", "no"]}',
  agent: '{"id": "kind", "agent": "Is this an invoice? Answer yes or no.", "input": "{{steps.text.result}}", "answers": ["yes", "no"]}',
  notify: '{"notify": "Filed {{event.file.name}}", "title": "Invoices"}',
  stop: '{"stop": "Nothing to do", "status": "succeeded"}',
  script: '{"id": "zip", "script": "zip -r ~/out.zip ~/Reports"}',
};

/**
 * @param {object} workflow
 * @param {{ commandInfo?: (cmd: string) => Promise<{exists: boolean, id?: string, risk?: string, didYouMean?: string[],
 *   checkArgs?: (args: object, opts: {dynamicKeys: Set<string>}) => Promise<string[]>}>,
 *   readsOf?: {command: (cmd: string, args: object) => Promise<string[]>, script: (text: string) => Promise<string[]>, asksPerson: (text: string) => Promise<string|null>} }} [options]
 *   readsOf: the private kinds a step reads, and why a script may not be saved: it holds a line that carries the person's
 *     own yes (permissions/WorkflowReads.js stepKinds). A line only known when it runs is refused then.
 * @returns {Promise<{ok: boolean, errors: object[], warnings: object[], approvals: object[], private: string[], scripts: object[], digest: string|null, stats: object}>}
 */
export async function validateWorkflow(workflow, { commandInfo = null, readsOf = null } = {}) {
  const errors = [];
  const warnings = [];
  const err = (at, code, message, expected, step = null) => errors.push({ at, ...(step ? { step } : {}), code, message, ...(expected ? { expected } : {}) });
  const warn = (at, code, message, step = null) => warnings.push({ at, ...(step ? { step } : {}), code, message });
  const approvals = new Map();
  const scripts = [];
  const reads = new Set();
  const stats = { steps: 0, commands: 0 };

  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
    err("", "NOT_AN_OBJECT", "A workflow is one JSON object", '{"name": "...", "steps": [...]}');
    return result();
  }
  for (const key of Object.keys(workflow)) {
    if (!TOP_KEYS.has(key)) err(key, "UNKNOWN_KEY", `Unknown top-level key "${key}"`, [...TOP_KEYS].join(", "));
  }
  if (typeof workflow.name !== "string" || !workflow.name.trim() || workflow.name.length > 120) err("name", "NAME_REQUIRED", "A workflow needs a name (1-120 characters)", '"name": "File invoices"');
  if (workflow.id !== undefined && (typeof workflow.id !== "string" || !ID_PATTERN.test(workflow.id))) err("id", "BAD_ID", `"id" must be lower-case letters, digits, - or _, starting with a letter (got ${JSON.stringify(workflow.id)})`, '"id": "file-invoices"');
  if (workflow.description !== undefined && (typeof workflow.description !== "string" || workflow.description.length > 2000)) err("description", "BAD_DESCRIPTION", '"description" is text up to 2000 characters');
  const limits = checkLimits(workflow.limits, err);
  checkSchedule(workflow.schedule, err);
  const sample = workflow.sample ?? {};
  if (workflow.sample !== undefined && (typeof sample !== "object" || Array.isArray(sample) || Object.keys(sample).some((k) => k !== "event" && k !== "context"))) {
    err("sample", "BAD_SAMPLE", '"sample" holds an example "event" and "context": the fields the steps read', '"sample": {"event": {"file": {"path": "/home/me/Downloads/a.pdf", "name": "a.pdf"}}}');
  }
  if (!Array.isArray(workflow.steps) || !workflow.steps.length) {
    err("steps", "STEPS_REQUIRED", "A workflow needs a non-empty list of steps", '"steps": [{"do": "...", ...}]');
    return result();
  }

  const ids = new Map();
  const allIds = new Set();
  (function collect(list) {
    for (const step of Array.isArray(list) ? list : []) {
      if (!step || typeof step !== "object") continue;
      if (typeof step.id === "string") allIds.add(step.id);
      for (const key of ["then", "else", "default", "steps"]) collect(step[key]);
      for (const branch of Object.values(step.cases && typeof step.cases === "object" ? step.cases : {})) collect(branch);
    }
  })(workflow.steps);
  const scope = { defined: new Map(), vars: new Set(), inEach: 0 };
  await walk(workflow.steps, ["steps"], scope, 1);
  if (stats.steps > MAX_STATIC_STEPS) err("steps", "TOO_MANY_STEPS", `A workflow has at most ${MAX_STATIC_STEPS} steps (found ${stats.steps})`, "split it into smaller workflows");
  return result();

  function result() {
    return {
      ok: errors.length === 0, errors, warnings,
      approvals: [...approvals.values()],
      private: [...reads],
      scripts,
      digest: errors.length === 0 ? digestOf(workflow) : null,
      stats,
    };
  }

  async function walk(list, path, scope, depth) {
    if (depth > MAX_DEPTH) {
      err(atOf(path), "TOO_DEEP", `Steps nest at most ${MAX_DEPTH} levels deep`, "move the inner part into its own workflow");
      return;
    }
    let ended = null;
    for (let index = 0; index < list.length; index += 1) {
      const here = [...path, index];
      const at = atOf(here);
      if (ended) {
        err(at, "UNREACHABLE", `This step can never run: ${ended} before it always ends the run`, "remove it, or move it before that step");
        ended = null; // one error per run of dead steps is enough
        break;
      }
      const step = list[index];
      stats.steps += 1;
      await checkStep(step, here, scope, depth);
      if (terminates(step)) ended = step.id ? `step "${step.id}"` : `the stop at ${at}`;
    }
  }

  async function checkStep(step, path, scope, depth) {
    const at = atOf(path);
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      err(at, "STEP_NOT_OBJECT", "Each step is an object with one kind key", STEP_KINDS.join(", "));
      return;
    }
    const kinds = STEP_KINDS.filter((kind) => Object.hasOwn(step, kind));
    if (kinds.length !== 1) {
      err(at, kinds.length ? "SEVERAL_KINDS" : "NO_KIND", kinds.length ? `A step has one kind; found ${kinds.join(" and ")}` : `A step needs one kind key: ${STEP_KINDS.join(", ")}`,
        kinds.length ? "split it into separate steps" : EXAMPLE.do, step.id);
      return;
    }
    const [kind] = kinds;
    const id = step.id;
    if (id !== undefined) {
      if (typeof id !== "string" || !ID_PATTERN.test(id)) err(at, "BAD_ID", `Step id ${JSON.stringify(id)} must be lower-case letters, digits, - or _, starting with a letter`, '"id": "move-file"');
      else if (ids.has(id)) err(at, "DUPLICATE_ID", `Step id "${id}" is already used at ${ids.get(id)}`, "a unique id", id);
      else ids.set(id, at);
    }
    const allowed = new Set([kind, "id", "note", ...STEP_KEYS[kind]]);
    for (const key of Object.keys(step)) {
      if (!allowed.has(key)) err(at, "UNKNOWN_KEY", `Unknown key "${key}" on a ${kind} step`, `${[...allowed].join(", ")}; e.g. ${EXAMPLE[kind]}`, id);
    }
    if (step.note !== undefined && typeof step.note !== "string") err(at, "BAD_NOTE", '"note" is text', null, id);
    const refs = (value, field) => checkRefs(value, `${at}.${field}`, scope, id);

    switch (kind) {
      case "do": await checkDo(step, at, scope, id); break;
      case "script": {
        if (typeof step.script !== "string" || !step.script.trim() || step.script.length > 4000) err(at, "SCRIPT_REQUIRED", '"script" is the exact shell text to run (1-4000 characters)', EXAMPLE.script, id);
        else if (hasTemplate(step.script)) err(`${at}.script`, "SCRIPT_TEMPLATE", "A script's text is approved exactly, so it cannot contain templates; pass values with a do step instead", "plain shell text", id);
        else {
          scripts.push({ at, step: id || null, text: step.script });
          for (const kind of await readsOf?.script(step.script) || []) reads.add(kind);
          const asks = await readsOf?.asksPerson(step.script);
          if (asks) err(`${at}.script`, "ASKS_PERSON", `Nobody can give the person's yes in a script. ${asks}`, undefined, id);
        }
        if (step.cwd !== undefined && typeof step.cwd !== "string") err(`${at}.cwd`, "BAD_CWD", '"cwd" is a folder path', null, id);
        checkOnError(step, at, id);
        addApproval("shell run", "local-write", at, `script: ${String(step.script).slice(0, 120)}`);
        stats.commands += 1;
        break;
      }
      case "if": {
        await conditionAt(step.if, `${at}.if`, scope, id);
        const arms = [fork(scope)];
        await branch(step.then, [...path, "then"], arms[0], depth, true, "then");
        if (step.else !== undefined) { arms.push(fork(scope)); await branch(step.else, [...path, "else"], arms[1], depth, true, "else"); }
        join(scope, step.else !== undefined ? arms : []);
        break;
      }
      case "switch": {
        if (typeof step.switch !== "string" || !step.switch) err(`${at}.switch`, "SWITCH_VALUE", '"switch" is the value to match, usually a template', EXAMPLE.switch, id);
        else refs(step.switch, "switch");
        if (!step.cases || typeof step.cases !== "object" || Array.isArray(step.cases) || !Object.keys(step.cases).length) err(`${at}.cases`, "CASES_REQUIRED", '"cases" maps each value to its steps', EXAMPLE.switch, id);
        const arms = [];
        if (step.cases && typeof step.cases === "object" && !Array.isArray(step.cases)) {
          for (const key of Object.keys(step.cases)) { arms.push(fork(scope)); await branch(step.cases[key], [...path, "cases", key], arms.at(-1), depth, true, `cases.${key}`); }
        }
        if (step.default !== undefined) { arms.push(fork(scope)); await branch(step.default, [...path, "default"], arms.at(-1), depth, true, "default"); }
        join(scope, step.default !== undefined ? arms : []);
        break;
      }
      case "each": {
        if (typeof step.each !== "string" || !/^\{\{[^{}]+\}\}$/u.test(step.each.trim())) err(`${at}.each`, "EACH_LIST", '"each" is one template naming a list', EXAMPLE.each, id);
        else {
          refs(step.each, "each");
          const ref = parsePath(step.each.trim().slice(2, -2).trim());
          if (ref && (ref[0] === "event" || ref[0] === "context")) {
            const value = getPath(sample?.[ref[0]], ref.slice(1));
            if (value !== undefined && !Array.isArray(value)) err(`${at}.each`, "EACH_NOT_LIST", `"${step.each}" is ${value === null ? "null" : typeof value} in the sample, not a list`, "a template naming a list", id);
          }
        }
        bounded(step.max, `${at}.max`, limits.maxLoop, "items", id);
        await branch(step.steps, [...path, "steps"], { ...fork(scope), inEach: scope.inEach + 1 }, depth, true, "steps"); // may run zero times
        if (id) scope.defined.set(id, "each");
        break;
      }
      case "repeat": {
        const r = step.repeat;
        if (!r || typeof r !== "object" || Array.isArray(r)) err(`${at}.repeat`, "REPEAT_SHAPE", '"repeat" holds "until", "max" and an optional "delayMs"', EXAMPLE.repeat, id);
        else {
          for (const key of Object.keys(r)) if (!["until", "max", "delayMs"].includes(key)) err(`${at}.repeat.${key}`, "UNKNOWN_KEY", `Unknown key "${key}" in repeat`, "until, max, delayMs", id);
          bounded(r.max, `${at}.repeat.max`, limits.maxLoop, "rounds", id);
          if (r.delayMs !== undefined && !(Number.isInteger(r.delayMs) && r.delayMs >= 0 && r.delayMs <= limits.maxWaitMs)) err(`${at}.repeat.delayMs`, "BAD_DELAY", `"delayMs" is 0 to ${limits.maxWaitMs} ms`, '"delayMs": 60000', id);
        }
        await branch(step.steps, [...path, "steps"], scope, depth, true, "steps");
        if (r && typeof r === "object") await conditionAt(r.until, `${at}.repeat.until`, scope, id); // may read what the body produced
        break;
      }
      case "wait": {
        const w = step.wait;
        const keys = w && typeof w === "object" && !Array.isArray(w) ? Object.keys(w) : [];
        if (keys.length !== 1 || !["ms", "until"].includes(keys[0])) err(`${at}.wait`, "WAIT_SHAPE", '"wait" is {"ms": N} or {"until": "<ISO time>"} (waiting for an event is a watch, not a step)', EXAMPLE.wait, id);
        else if (keys[0] === "ms" && !(Number.isInteger(w.ms) && w.ms >= 0 && w.ms <= limits.maxWaitMs)) err(`${at}.wait.ms`, "WAIT_UNBOUNDED", `"ms" is 0 to ${limits.maxWaitMs} (limits.maxWaitMs)`, '"ms": 60000', id);
        else if (keys[0] === "ms" && w.ms >= limits.maxRunMs) err(`${at}.wait.ms`, "WAIT_PAST_RUN_LIMIT", `Waiting ${w.ms} ms reaches the run's time limit (limits.maxRunMs = ${limits.maxRunMs}); the run would fail`, "a shorter wait or a larger limits.maxRunMs", id);
        else if (keys[0] === "until") {
          if (typeof w.until !== "string") err(`${at}.wait.until`, "WAIT_UNTIL", '"until" is an ISO time or a template', '"until": "2026-12-07T09:00:00Z"', id);
          else if (hasTemplate(w.until)) refs(w.until, "wait.until");
          else if (Number.isNaN(Date.parse(w.until))) err(`${at}.wait.until`, "WAIT_UNTIL", `"${w.until}" is not a time`, '"until": "2026-12-07T09:00:00Z"', id);
        }
        break;
      }
      case "set": {
        const s = step.set;
        if (!s || typeof s !== "object" || Array.isArray(s) || !Object.keys(s).length) err(`${at}.set`, "SET_SHAPE", '"set" maps names to values', EXAMPLE.set, id);
        else for (const [name, value] of Object.entries(s)) {
          if (!ID_PATTERN.test(name)) err(`${at}.set.${name}`, "BAD_NAME", `"${name}" must be lower-case letters, digits, - or _`, '"count"', id);
          refs(value, `set.${name}`);
          scope.vars.add(name);
        }
        break;
      }
      case "ask": {
        if (typeof step.ask !== "string" || !step.ask.trim()) err(`${at}.ask`, "ASK_TEXT", '"ask" is the question for the person', EXAMPLE.ask, id);
        else refs(step.ask, "ask");
        if (step.options !== undefined && !(Array.isArray(step.options) && step.options.length >= 2 && step.options.length <= 10 && step.options.every((o) => typeof o === "string" && o))) {
          err(`${at}.options`, "ASK_OPTIONS", '"options" is 2-10 answers as text', '"options": ["yes", "no"]', id);
        }
        if (step.timeoutMs !== undefined && !(Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 && step.timeoutMs <= LIMITS.maxWaitMs.cap)) err(`${at}.timeoutMs`, "BAD_TIMEOUT", `"timeoutMs" is 1 to ${LIMITS.maxWaitMs.cap}`, null, id);
        if (!id) warn(at, "UNREAD_ANSWER", "Give this ask an id so later steps can read the answer ({{steps.<id>.answer}})");
        else scope.defined.set(id, "ask");
        break;
      }
      case "agent": {
        if (typeof step.agent !== "string" || !step.agent.trim() || step.agent.length > 4000) err(`${at}.agent`, "AGENT_TEXT", '"agent" is the instruction for the model (1-4000 characters)', EXAMPLE.agent, id);
        else refs(step.agent, "agent");
        if (step.input !== undefined) refs(step.input, "input");
        if (step.answers !== undefined && !(Array.isArray(step.answers) && step.answers.length >= 2 && step.answers.length <= 20 && step.answers.every((a) => typeof a === "string" && a))) {
          err(`${at}.answers`, "AGENT_ANSWERS", '"answers" is 2-20 allowed answers as text', '"answers": ["yes", "no"]', id);
        }
        if (!id) err(at, "AGENT_ID", "An agent step needs an id: its answer is what later steps use", '"id": "kind"');
        else scope.defined.set(id, "agent");
        break;
      }
      case "notify": {
        if (typeof step.notify !== "string" || !step.notify.trim() || step.notify.length > 1000) err(`${at}.notify`, "NOTIFY_TEXT", '"notify" is the message text (1-1000 characters)', EXAMPLE.notify, id);
        else refs(step.notify, "notify");
        if (step.title !== undefined) { if (typeof step.title !== "string") err(`${at}.title`, "BAD_TITLE", '"title" is text', null, id); else refs(step.title, "title"); }
        break;
      }
      case "stop": {
        if (typeof step.stop !== "string") err(`${at}.stop`, "STOP_REASON", '"stop" is the reason the run ends', EXAMPLE.stop, id);
        else refs(step.stop, "stop");
        if (step.status !== undefined && !["succeeded", "failed"].includes(step.status)) err(`${at}.status`, "STOP_STATUS", '"status" is "succeeded" or "failed"', '"status": "succeeded"', id);
        break;
      }
      default: break;
    }
    if (typeof id === "string" && !scope.defined.has(id)) scope.defined.set(id, kind);
  }

  /** A branch sees what came before it; what it defines is its own. */
  function fork(scope) {
    return { ...scope, defined: new Map(scope.defined), vars: new Set(scope.vars) };
  }

  /** After a branching step, only what every branch defined is sure to exist. */
  function join(scope, arms) {
    if (!arms.length) return;
    for (const [key, kind] of arms[0].defined) if (!scope.defined.has(key) && arms.every((a) => a.defined.has(key))) scope.defined.set(key, kind);
    for (const name of arms[0].vars) if (arms.every((a) => a.vars.has(name))) scope.vars.add(name);
  }

  async function branch(list, path, scope, depth, required, label) {
    const at = atOf(path);
    if (list === undefined && !required) return;
    if (!Array.isArray(list) || !list.length) {
      err(at, "BRANCH_REQUIRED", `"${label}" is a non-empty list of steps`, `"${label}": [{...}]`);
      return;
    }
    await walk(list, path, scope, depth + 1);
  }

  async function checkDo(step, at, scope, id) {
    stats.commands += 1;
    if (typeof step.do !== "string" || !step.do.trim()) {
      err(`${at}.do`, "COMMAND_REQUIRED", '"do" names one OS command: a pack command ("files move") or a catalogue id ("rpc:Class.method", "app:<app>:<command>", "setting:<group>.<key>")', EXAMPLE.do, id);
      return;
    }
    if (hasTemplate(step.do)) {
      err(`${at}.do`, "COMMAND_TEMPLATE", "The command is fixed when the workflow is approved; put changing values in args", EXAMPLE.do, id);
      return;
    }
    const args = step.args ?? {};
    if (step.args !== undefined && (typeof args !== "object" || Array.isArray(args) || args === null)) {
      err(`${at}.args`, "ARGS_OBJECT", '"args" is an object of the command\'s inputs', EXAMPLE.do, id);
      return;
    }
    checkOnError(step, at, id);
    checkRefs(args, `${at}.args`, scope, id);
    if (id) scope.defined.set(id, "do");
    if (!commandInfo) return;
    const info = await commandInfo(step.do.trim()).catch((error) => ({ exists: false, error: error.message }));
    if (!info?.exists) {
      err(`${at}.do`, "UNKNOWN_COMMAND", `No OS command "${step.do}"${info?.error ? ` (${info.error})` : ""}`,
        info?.didYouMean?.length ? `one of: ${info.didYouMean.join(", ")}` : "find the command with os find <words> / caps <area>", id);
      return;
    }
    if (info.useScript) { err(`${at}.do`, "USE_SCRIPT", `Terminal commands ("${step.do}") run as script steps, whose exact text is approved`, EXAMPLE.script, id); return; }
    if (info.agent === false) { err(`${at}.do`, "NOT_FOR_AGENTS", `"${step.do}" is not available to agents or workflows`, null, id); return; }
    const risk = typeof info.riskFor === "function" ? await info.riskFor(args) : info.risk;
    if (risk === "privileged") { err(`${at}.do`, "PRIVILEGED", `"${step.do}" needs your administrator password each time, so it cannot run inside a workflow`, "run it yourself, or leave it out", id); return; }
    if (risk && risk !== "read") addApproval(step.do.trim(), risk, at);
    for (const kind of await readsOf?.command(step.do.trim(), args) || []) reads.add(kind);
    // Arguments are checked against the command's own schema. Templates over the sample event
    // are checked with the sample's values; a value only known at run time (a step's result) is
    // checked for presence here and for type when the step runs.
    if (typeof info.checkArgs === "function") {
      const dynamicKeys = new Set();
      const known = {};
      for (const [key, value] of Object.entries(args)) {
        if (!hasTemplate(value)) { known[key] = value; continue; }
        try { known[key] = resolveTemplates(value, { event: sample?.event ?? {}, context: sample?.context ?? {} }); } catch { known[key] = value; dynamicKeys.add(key); }
      }
      const problems = await info.checkArgs(known, { dynamicKeys }).catch((error) => [error.message]);
      for (const problem of problems || []) err(`${at}.args`, "BAD_ARGS", `"${step.do}": ${problem}`, info.usage || "the command's inputs (caps / --help)", id);
    }
  }

  function checkOnError(step, at, id) {
    if (step.onError !== undefined && !["stop", "continue"].includes(step.onError)) err(`${at}.onError`, "BAD_ON_ERROR", '"onError" is "stop" (the default) or "continue"', '"onError": "continue"', id);
  }

  function addApproval(command, risk, at, detail = null) {
    const key = `${command}\u0000${detail || ""}`;
    const entry = approvals.get(key) || { command, risk, steps: [], ...(detail ? { detail } : {}) };
    const order = ["read", "local-write", "outward", "destructive"]; // two steps with one command: the stronger is approved
    if (order.indexOf(risk) > order.indexOf(entry.risk)) entry.risk = risk;
    entry.steps.push(at);
    approvals.set(key, entry);
  }

  async function conditionAt(cond, at, scope, id) {
    const { problems, reads } = checkCondition(cond);
    for (const p of problems) err(at, "BAD_CONDITION", p.message, p.expected, id);
    for (const read of reads) {
      if (typeof read === "string") checkRef(read, at, scope, id, true);
      else checkRef(read.template, at, scope, id, false);
    }
  }

  function checkRefs(value, at, scope, id) {
    for (const ref of refsIn(value)) checkRef(ref, at, scope, id, false);
  }

  function checkRef(ref, at, scope, id, isField) {
    const show = isField ? `"${ref}"` : `"{{${ref}}}"`;
    const path = parsePath(ref);
    if (!path) { err(at, "BAD_REFERENCE", `${show} is not a path`, "a path like event.file.path or steps.<id>.result", id); return; }
    const [root, ...rest] = path;
    if (!ROOTS.has(root)) { err(at, "BAD_REFERENCE", `${show} starts with "${root}"; references start with ${[...ROOTS].join(", ")}`, "event.*, context.*, steps.<id>.result, vars.<name>, item, run.id", id); return; }
    if (root === "event" || root === "context") {
      const declared = sample?.[root];
      if (!declared || typeof declared !== "object") {
        err(at, "UNDECLARED_INPUT", `${show} reads the ${root}, but "sample.${root}" does not declare its fields`, `"sample": {"${root}": {...the fields the steps read...}}`, id);
      } else if (rest.length && getPath(declared, rest) === undefined) {
        err(at, "UNKNOWN_FIELD", `${show}: "sample.${root}" has no field ${rest.join(".")}`, `one of: ${fieldList(declared).slice(0, 12).join(", ") || "(none)"}`, id);
      }
      return;
    }
    if (root === "steps") {
      const [stepId, field] = rest;
      if (typeof stepId !== "string") { err(at, "BAD_REFERENCE", `${show} needs a step id: steps.<id>.result`, null, id); return; }
      if (!scope.defined.has(stepId)) {
        const later = allIds.has(stepId);
        err(at, "UNKNOWN_STEP", later ? `${show} reads step "${stepId}" before it has run` : `${show}: no earlier step has id "${stepId}"`,
          `one of: ${[...scope.defined.keys()].join(", ") || "(no earlier steps with ids)"}`, id);
        return;
      }
      if (!RESULT_KINDS.has(scope.defined.get(stepId))) { err(at, "NO_RESULT", `Step "${stepId}" is a ${scope.defined.get(stepId)} step and has no result`, null, id); return; }
      if (field !== undefined && !STEP_FIELDS.has(field)) err(at, "BAD_STEP_FIELD", `${show}: a step has ${[...STEP_FIELDS].join(", ")}, not "${field}"`, `steps.${stepId}.result`, id);
      return;
    }
    if (root === "vars") {
      if (!rest.length || !scope.vars.has(rest[0])) err(at, "UNKNOWN_VAR", `${show}: no earlier set step sets "${rest[0] ?? ""}"`, `one of: ${[...scope.vars].join(", ") || "(none set yet)"}`, id);
      return;
    }
    if (root === "item") {
      if (!scope.inEach) err(at, "ITEM_OUTSIDE_EACH", `${show} is only available inside an each step's steps`, null, id);
      return;
    }
    if (root === "run" && (!rest.length || !RUN_FIELDS.has(rest[0]))) err(at, "BAD_REFERENCE", `${show}: run has ${[...RUN_FIELDS].join(", ")}`, null, id);
  }

  function bounded(value, at, cap, what, id) {
    if (!(Number.isInteger(value) && value >= 1 && value <= cap)) err(at, "UNBOUNDED_LOOP", `Loops are bounded: "max" is 1 to ${cap} ${what} (limits.maxLoop)`, `"max": ${Math.min(50, cap)}`, id);
  }
}

function checkLimits(own, err) {
  const out = {};
  if (own !== undefined && (typeof own !== "object" || Array.isArray(own) || own === null)) err("limits", "BAD_LIMITS", '"limits" is an object', `{${Object.keys(LIMITS).join(", ")}}`);
  for (const [key, { default: fallback, cap }] of Object.entries(LIMITS)) {
    const value = own?.[key];
    if (value === undefined) { out[key] = fallback; continue; }
    if (!(Number.isInteger(value) && value >= 1 && value <= cap)) { err(`limits.${key}`, "BAD_LIMIT", `"${key}" is 1 to ${cap}`, `"${key}": ${fallback}`); out[key] = fallback; } else out[key] = value;
  }
  for (const key of Object.keys(own && typeof own === "object" ? own : {})) if (!(key in LIMITS)) err(`limits.${key}`, "UNKNOWN_KEY", `Unknown limit "${key}"`, Object.keys(LIMITS).join(", "));
  return out;
}

function terminates(step) {
  if (!step || typeof step !== "object") return false;
  if ("stop" in step) return true;
  const ends = (list) => Array.isArray(list) && list.length > 0 && terminates(list[list.length - 1]);
  if ("if" in step) return ends(step.then) && ends(step.else);
  if ("switch" in step) return step.default !== undefined && ends(step.default) && Object.values(step.cases || {}).every(ends);
  return false;
}

function fieldList(value, prefix = "", out = []) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) {
      const name = prefix ? `${prefix}.${key}` : key;
      out.push(name);
      if (item && typeof item === "object" && !Array.isArray(item)) fieldList(item, name, out);
    }
  }
  return out;
}
