#!/usr/bin/env bun
import { Command } from 'commander';
import { execFileSync } from 'child_process';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { readFile, stat, mkdir as mkdirAsync, writeFile as writeFileAsync, rename as renameAsync, rm as rmAsync, chown as chownAsync } from 'fs/promises';
import { provisionAssistantSettings, provisionCredentialAccount, provisionCloudDrive } from './provision-accounts.js';
import { createInterface } from 'readline';
import { join } from 'path';
import { waitForUiReady, exactUiTarget } from './ui-readiness.js';
import { removedDataText, userctlErrorText } from './userctl-error.js';
import { uiContractEntries } from '../core/agent-contract-entries.js';
import { rankContracts } from '../core/contract-search.js';
import { rpcErrorFromFrame, rpcErrorText } from './rpc-error.js';
import { runShotList, validateShotList, shotListCaller } from './shot-runner.js';
import { prepareRecording, restoreRecording } from './recording-prep.js';
import { uiLogin, parseShowSession } from './ui-login.js';
import { authPrompt, AuthPromptError, listDialogs, systemDeps as authPromptDeps, isDevImage, scrub as scrubSecret } from './ui-auth-prompt.js';
import { appDocFile, catalogueGuide, markdownSection, normalizeDocRef, parseAppDocRef, sectionAnchors } from '../server/ai/catalogue/AgentDocRefs.js';
import { registerCliGroups, cliGroupRisk, absolutePath } from '../server/ai/commands/cli/CliGroup.js';
import { CLI_GROUPS } from '../server/ai/commands/cli/index.js';
import { leftOutCommands } from '../server/ai/commands/cli/leftOut.js';
import { createCommandRegistry } from '../server/ai/commands/index.js';

const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");
const GREETD_CONFIG_PATH = "/etc/greetd/config.toml";
const SESSION_ROOT = process.env.APPMAGE_SESSION_ROOT || "/run/appmage/sessions";
const AGENT_DOCS_ROOT = process.env.APPMAGE_AGENT_DOCS_ROOT || "/usr/share/doc/appmage/ai-agent";
const AGENT_CONTRACTS_ROOT = process.env.APPMAGE_AGENT_CONTRACTS_ROOT || "/usr/share/appmage/agent-contracts";

function readAgentDocsManifest() {
  const manifestPath = join(AGENT_DOCS_ROOT, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`AppMageOS agent documentation manifest not found: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.topics)) {
    throw new Error('Unsupported or invalid AppMageOS agent documentation manifest');
  }
  return manifest;
}

// The same three kinds of reference as the Assistant's "docs show" (AgentDocRefs.js).
function resolveAgentDocTopic(reference) {
  if (/\//u.test(String(reference))) {
    const catalogue = JSON.parse(readFileSync(join(AGENT_CONTRACTS_ROOT, 'catalogue.json'), 'utf8'));
    reference = normalizeDocRef(reference, catalogue.sources?.apps?.apps);
  }
  if (parseAppDocRef(reference) || String(reference).startsWith('guide:')) {
    const catalogue = JSON.parse(readFileSync(join(AGENT_CONTRACTS_ROOT, 'catalogue.json'), 'utf8'));
    const guide = catalogueGuide(reference, catalogue.entries);
    if (guide) return { manifest: null, topic: { id: guide.id }, content: guide.content };
    const found = appDocFile(reference, catalogue.sources?.apps?.apps);
    if (!found || !existsSync(found.file)) throw new Error(`Unknown guide: ${reference}. App guides are <app id>/<name>, e.g. org.appmage.Studio/usage.`);
    const content = readFileSync(found.file, 'utf8');
    if (!found.section) return { manifest: null, topic: { id: `${found.appId}/${found.doc}`, app: found.appId }, content };
    const section = markdownSection(content, found.section);
    if (section === null) throw new Error(`No section #${found.section} in ${found.appId}/${found.doc}. Its sections: ${sectionAnchors(content).join(', ')}.`);
    return { manifest: null, topic: { id: `${found.appId}/${found.doc}#${found.section}`, app: found.appId }, content: section };
  }
  const manifest = readAgentDocsManifest();
  const topic = manifest.topics.find(item => item.id === reference || item.path === reference);
  if (!topic || !/^[A-Za-z0-9._-]+\.md$/u.test(topic.path)) {
    throw new Error(`Unknown AppMageOS agent documentation topic: ${reference}`);
  }
  return { manifest, topic, content: readFileSync(join(AGENT_DOCS_ROOT, topic.path), 'utf8') };
}

// One file, written by scripts/generate-agent-catalogue.mjs: its `sources` hold the os-cfg
// commands (cli), RPC methods (rpc), apps (apps) and UI primitives (ui).
let agentCatalogueSources = null;
function readAgentContractShard(kind) {
  if (!['cli', 'rpc', 'ui', 'apps'].includes(kind)) throw new Error(`Unknown agent contract kind: ${kind}`);
  if (!agentCatalogueSources) {
    const file = join(AGENT_CONTRACTS_ROOT, 'catalogue.json');
    if (!existsSync(file)) throw new Error(`AppMageOS agent catalogue not found: ${file}`);
    const document = JSON.parse(readFileSync(file, 'utf8'));
    if (!document.sources) throw new Error(`AppMageOS agent catalogue has no sources: ${file}`);
    agentCatalogueSources = document.sources;
  }
  return agentCatalogueSources[kind];
}

function contractEntries(kind, shard) {
  if (kind === 'cli') return shard.commands.map(item => ({ id: item.path, description: item.description || '', contract: item }));
  if (kind === 'rpc') return shard.methods.map(item => ({ id: item.id, description: item.description || '', contract: item }));
  if (kind === 'apps') return shard.apps.map(item => ({ id: item.id, description: item.guidance?.purpose || item.identity?.name || '', contract: item }));
  return uiContractEntries(shard);
}


function getAutologinStatusLocal() {
  if (!existsSync(GREETD_CONFIG_PATH)) {
    throw new Error(`Greetd config not found at ${GREETD_CONFIG_PATH}`);
  }
  const content = readFileSync(GREETD_CONFIG_PATH, "utf8");
  const lines = content.split("\n");
  let inInitialSession = false;
  let enabled = false;
  let user = null;
  let command = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "[initial_session]") {
      inInitialSession = true;
      enabled = true;
    } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inInitialSession = false;
    } else if (inInitialSession) {
      if (trimmed.startsWith("user")) {
        const match = trimmed.match(/user\s*=\s*"(.*)"/);
        if (match) user = match[1];
      } else if (trimmed.startsWith("command")) {
        const match = trimmed.match(/command\s*=\s*"(.*)"/);
        if (match) command = match[1];
      }
    }
  }

  let commentedUser = null;
  let inCommentedSession = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "# [initial_session]" || trimmed === "#[initial_session]") {
      inCommentedSession = true;
    } else if (trimmed.startsWith("# [") || trimmed.startsWith("#[")) {
      inCommentedSession = false;
    } else if (inCommentedSession) {
      if (trimmed.startsWith("# user") || trimmed.startsWith("#user")) {
        const match = trimmed.match(/#\s*user\s*=\s*"(.*)"/);
        if (match) commentedUser = match[1];
      }
    }
  }

  return {
    enabled: enabled && !!user,
    user: user || commentedUser || "appmage",
    command: command || "/usr/local/bin/appmage-start-session"
  };
}

function enableAutologinLocal(username) {
  if (!/^[A-Za-z0-9_-]+$/.test(username)) throw new Error("Invalid username");
  configureAutologin({ enabled: true, username });
}

/** Root1's own code: one set of rules for who can log in automatically. */
function configureAutologin(config) {
  try {
    execFileSync("python3", ["-I", "-c", 'import sys; sys.path.insert(0, "/usr/lib/appmage"); from appmage_dbus_server.system_config import cli_autologin; sys.exit(cli_autologin(sys.stdin.read()))'], // stdin-ok: Python's own input; execFileSync writes it and throws when it can't
      { input: JSON.stringify(config), stdio: ["pipe", "inherit", "pipe"] });
  } catch (error) {
    throw new Error(String(error.stderr || "").trim() || "Automatic login was not changed.");
  }
}

function disableAutologinLocal() {
  configureAutologin({ enabled: false });
}

const program = new Command();
program
  .name('os-cfg')
  .description('AppMageOS System Configuration Tool')
  .version('1.0.0');

// Risk class (src/core/agent-risk.js) for os-cfg commands whose name has no verb.
// Generic dispatchers (rpc call/shell, ui eval) run whatever they are given as root, so
// they are gated as privileged; the operation they carry is classified on its own.
const CLI_RISK = {
  // Commands defined once for os-cfg and the os tool carry their own risk class.
  ...Object.assign({}, ...CLI_GROUPS.map(cliGroupRisk))
};

function serializeCommand(command, parentPath = []) {
  const commandPath = command === program ? [] : [...parentPath, command.name()];
  return {
    path: commandPath.join(' '),
    name: command.name(),
    aliases: command.aliases(),
    description: command.description() || '',
    // Whether the command does something itself (a group without one prints
    // help), and its declared risk class when its name has no verb to classify it by.
    action: Boolean(command._actionHandler),
    ...(CLI_RISK[commandPath.join(' ')] ? { risk: CLI_RISK[commandPath.join(' ')] } : {}),
    arguments: command.registeredArguments.map(argument => ({
      name: argument.name(),
      required: Boolean(argument.required),
      variadic: Boolean(argument.variadic),
      description: argument.description || '',
      defaultValue: argument.defaultValue ?? null
    })),
    options: command.options.map(option => ({
      flags: option.flags,
      long: option.long || null,
      short: option.short || null,
      required: Boolean(option.mandatory),
      optionalValue: Boolean(option.optional),
      variadic: Boolean(option.variadic),
      description: option.description || '',
      defaultValue: option.defaultValue ?? null
    })),
    // A hidden command is an older name for one listed elsewhere (`agent web` is `web`).
    commands: command.commands.filter(child => !child._hidden).map(child => serializeCommand(child, commandPath))
  };
}

function flattenCommandTree(command, output = []) {
  if (command.path) {
    const { commands, ...entry } = command;
    output.push(entry);
  }
  for (const child of command.commands) flattenCommandTree(child, output);
  return output;
}

function printFullHelp(cmd, indent = '  ') {
    if (cmd === program) {
        print(`\n\x1b[1;36mAppMageOS CLI (os-cfg <command> [options])\x1b[0m\n`);
    } else if (indent === '  ') {
        const commandPath = [];
        let p = cmd;
        while (p && p !== program) {
            commandPath.unshift(p.name());
            p = p.parent;
        }
        const groupDesc = cmd.description() ? ` - \x1b[33m${cmd.description()}\x1b[0m` : '';
        print(`\n  \x1b[1;36m${commandPath.join(' ').toUpperCase()}\x1b[0m${groupDesc}`);
    }

    const subcommands = cmd.commands.filter(sub => !sub._hidden);
    if (subcommands.length > 0) {
        for (const sub of subcommands) {
            const commandPath = [];
            let parent = sub;
            while (parent && parent !== program) {
                commandPath.unshift(parent.name());
                parent = parent.parent;
            }

            if (sub.commands.length === 0 || sub._actionHandler) {
                const args = sub.registeredArguments.map(arg => `<${arg.name()}>`).join(' ');
                const optList = sub.options.map(opt => opt.mandatory ? opt.flags : `[${opt.flags}]`);

                const rawBaseCmd = `    ${commandPath.join(' ')} ${args}`.trimEnd();
                const cmdPathStr = `\x1b[32m${commandPath.join(' ')}\x1b[0m`;
                const baseCmdColored = `    ${cmdPathStr} ${args}`.trimEnd();

                const descStr = sub.description() || '';

                const termWidth = process.stdout.columns || 120;
                const padLen = 45;
                const maxOptWidth = Math.min(45, Math.max(20, Math.floor((termWidth - padLen - 5) / 2)));
                const descStartPos = padLen + maxOptWidth + 2;
                const maxDescWidth = termWidth - descStartPos - 2;

                let optLines = [];
                let currentOptLine = '';
                for (const opt of optList) {
                    if (currentOptLine.length + opt.length + 1 > maxOptWidth) {
                        if (currentOptLine) optLines.push(currentOptLine.trim());
                        currentOptLine = opt + ' ';
                    } else {
                        currentOptLine += opt + ' ';
                    }
                }
                if (currentOptLine) optLines.push(currentOptLine.trim());
                if (optLines.length === 0) optLines.push('');

                let descLines = [];
                if (descStr) {
                    const words = descStr.split(' ');
                    let currentDescLine = '# ';
                    for (const word of words) {
                        if (currentDescLine.length + word.length + 1 > Math.max(20, maxDescWidth)) {
                            descLines.push(currentDescLine.trim());
                            currentDescLine = '# ' + word + ' ';
                        } else {
                            currentDescLine += word + ' ';
                        }
                    }
                    if (currentDescLine) descLines.push(currentDescLine.trim());
                } else {
                    descLines.push('');
                }

                const totalLines = Math.max(optLines.length, descLines.length);
                let linesPrinted = 0;

                if (rawBaseCmd.length > padLen) {
                    if (optLines[0] === '' && descLines[0] === '') {
                        print(baseCmdColored);
                        linesPrinted = 1;
                    } else {
                        print(baseCmdColored);
                        for (let i = 0; i < totalLines; i++) {
                            const optPart = (optLines[i] || '').padEnd(maxOptWidth);
                            const descPart = descLines[i] ? `\x1b[33m${descLines[i]}\x1b[0m` : '';
                            print(`${''.padEnd(padLen)} \x1b[36m${optPart}\x1b[0m ${descPart}`);
                        }
                        linesPrinted = totalLines + 1;
                    }
                } else {
                    const padding = ' '.repeat(padLen - rawBaseCmd.length);
                    for (let i = 0; i < totalLines; i++) {
                        const optPart = (optLines[i] || '').padEnd(maxOptWidth);
                        const descPart = descLines[i] ? `\x1b[33m${descLines[i]}\x1b[0m` : '';

                        if (i === 0) {
                            print(`${baseCmdColored}${padding} \x1b[36m${optPart}\x1b[0m ${descPart}`);
                        } else {
                            print(`${''.padEnd(padLen)} \x1b[36m${optPart}\x1b[0m ${descPart}`);
                        }
                    }
                    linesPrinted = totalLines;
                }

                if (linesPrinted > 1 || rawBaseCmd.length > padLen) {
                    print('');
                }
            }

            printFullHelp(sub, indent + (sub.commands.length > 0 ? '' : '  '));
        }
    }
}

function overrideHelp(command) {
    const leafHelp = command.helpInformation.bind(command);
    command.helpInformation = () => '';
    command.outputHelp = () => {
        if (command.commands.length === 0) {
            print(leafHelp());
            return;
        }
        printFullHelp(command);
        print('');
    };
    command.commands.forEach(sub => overrideHelp(sub));
}

/** For a caller that goes on after some errors; every other command uses callRpc. */
async function callRpcOrThrow(method, params = {}, timeout = undefined) {
  const currentUid = process.getuid?.() || 0;
  const requested = process.env.APPMAGE_UID || (currentUid > 0 ? String(currentUid) : "1000");
  return await callDirectSessionRpc(resolveUid(requested), method, params, timeout);
}

function endOnRpcError(err) {
  printError(`\x1b[31mError communicating with the AppMageOS user runtime: ${err.message}\x1b[0m`);
  process.exit(1);
}

/** Ends the program with a message on any error, so a `catch` around it never runs. */
async function callRpc(method, params = {}, timeout = undefined) {
  try { return await callRpcOrThrow(method, params, timeout); } catch (err) { return endOnRpcError(err); }
}

// Register Autologin commands





// Register User commands

function runHomedUserctl(action, username, payload = {}, { quiet = false } = {}) {
  if (process.getuid?.() !== 0) throw new Error("This command requires sudo.");
  // quiet: the caller prints the helper's reason itself (userctlErrorText), once.
  return execFileSync('/usr/lib/appmage/appmage-userctl', [action, username], { input: JSON.stringify(payload), encoding: 'utf8',
    ...(quiet ? { stdio: ['pipe', 'pipe', 'pipe'] } : {}) });
}






/** Erasing a person's data is a person's own decision, never the Assistant's or an automation's. */
function refuseForAssistant() {
  if (!ACTOR_CONTEXT) return false;
  printError("Erasing a person's data needs a person to do it: Settings, Storage.");
  process.exitCode = 1;
  return true;
}

/** One Root1 method as root, for the commands that have no helper of their own. */
function callRoot1(method, signature = "", ...args) {
  if (process.getuid?.() !== 0) throw new Error("This command requires sudo.");
  const reply = execFileSync('busctl', ['--system', '--json=short', '--timeout=120', 'call', 'org.appmage.Root1', '/org/appmage/Root1',
    'org.appmage.Root1', method, ...(signature ? [signature, ...args] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(JSON.parse(reply).data[0]);
}

// Subsystem and universal application management
const printData = (value, options = {}) => {
  if (options.json) print(JSON.stringify(value, null, 2));
  else if (Array.isArray(value)) value.forEach(item => print(`${item.id || item.name}\t${item.name || ""}\t${item.enabled ?? item.installed ?? ""}\t${item.provider || ""}`));
  else print(JSON.stringify(value, null, 2));
};


// ─── RPC Debugger ────────────────────────────────────────────────────────────

function resolveUsername(uid) {
  try {
    const line = execFileSync("getent", ["passwd", "--", String(uid)], { encoding: "utf8" }).trim();
    return line.split(":")[0];
  } catch (e) {
    throw new Error(`No user found for UID ${uid}`);
  }
}

function resolveUid(username) {
  if (username === undefined || username === "") return process.getuid(); // --uid omitted: the current user
  if (/^\d+$/.test(username)) return Number(username);
  try {
    const line = execFileSync("getent", ["passwd", "--", String(username)], { encoding: "utf8" }).trim();
    return Number(line.split(":")[2]);
  } catch (e) {
    throw new Error(`Unknown user: ${username}`);
  }
}

// Frame codec: 4-byte big-endian length prefix + UTF-8 JSON payload.
function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj));
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function decodeFrames(buffer, chunk) {
  let pending = buffer.length ? Buffer.concat([buffer, Buffer.from(chunk)]) : Buffer.from(chunk);
  const frames = [];
  while (pending.length >= 4) {
    const length = pending.readUInt32BE(0);
    if (pending.length < 4 + length) break;
    frames.push(JSON.parse(pending.subarray(4, 4 + length).toString("utf8")));
    pending = pending.subarray(4 + length);
  }
  return { frames, remainder: pending };
}

/**
 * Open a raw connection to the session transport socket and perform the
 * gateway:open handshake.  Resolves once the session is ready.
 * Returns { socket, send(obj), close() }.
 */
async function openTransportSession(uid, onMessage, onClose, identity = {}) {
  let socketPath = join(SESSION_ROOT, String(uid), "transport.sock");
  if (!existsSync(socketPath)) {
    const candidate = join(SESSION_ROOT, String(uid), "runtime.sock");
    if (existsSync(candidate)) socketPath = candidate;
  }
  if (!existsSync(socketPath)) {
    // ENOENT: a session that is still starting (a greeter right after a logout) is retried by
    // readiness waits instead of failing them.
    throw Object.assign(new Error(`Transport socket not found: ${socketPath}\n  Is the session running? Check: systemctl status user-session-server@${uid}.service`), { code: "ENOENT" });
  }

  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let resolved = false;
    let bunSocket = null;

    const send = (obj) => {
      if (!bunSocket) throw new Error("Socket not connected");
      bunSocket.write(encodeFrame(obj));
    };
    const close = () => bunSocket?.end();

    // Fail fast if socket doesn't connect within 3 seconds
    const connectTimer = setTimeout(() => {
      if (!resolved) { resolved = true; reject(new Error(`Connection timed out to ${socketPath}`)); }
    }, 3000);

    Bun.connect({
      unix: socketPath,
      socket: {
        open(sock) {
          bunSocket = sock;
          clearTimeout(connectTimer);
          // Send gateway:open preface immediately
          const username = resolveUsername(uid);
          sock.write(encodeFrame({
            v: 1,
            type: "gateway:open",
            identity: {
              uid: String(uid),
              user: username,
              userId: `unix:${uid}`,
              appId: identity.appId || "user-session-server",
              local: true // a program on the session's private socket, not a page (session/main.js)
            }
          }));
          // RawTransportServer never sends an ack — resolve right after sending preface.
          // Any auth failure will arrive as an error frame or a socket close.
          if (!resolved) { resolved = true; resolve({ send, close, socket: sock }); }
        },
        data(_sock, chunk) {
          const decoded = decodeFrames(buffer, chunk);
          buffer = decoded.remainder;
          for (const msg of decoded.frames) onMessage(msg);
        },
        close() { onClose?.(); },
        error(_, err) {
          if (!resolved) { resolved = true; clearTimeout(connectTimer); reject(err); }
          else onClose?.(err);
        }
      }
    }).catch(err => { if (!resolved) { resolved = true; clearTimeout(connectTimer); reject(err); } });
  });
}

// The Assistant's sandboxed shell runs os-cfg through AgentOsCfgBroker, which sets
// APPMAGE_ACTOR=assistant outside the sandbox (the sandbox cannot unset it). Every request then
// says so, and UI calls refuse human-only controls (helpers/agent-actor.js). A person's own
// os-cfg sends nothing.
const ACTOR_CONTEXT = ["assistant", "automation"].includes(process.env.APPMAGE_ACTOR) ? { actor: process.env.APPMAGE_ACTOR, ...(process.env.APPMAGE_THREAD ? { thread: process.env.APPMAGE_THREAD } : {}) } : null;
const withActor = (context = {}) => (ACTOR_CONTEXT ? { ...context, ...ACTOR_CONTEXT } : context);

/** No answer in time. The code says so to a caller; the words are for a person: what was asked for may go on. */
const timedOut = (timeout, method) => Object.assign(new Error(`Timed out after ${timeout}ms waiting for ${method}. It may still be running: look at the present state before you start it again.`), { code: "ETIMEDOUT" });

async function callDirectSessionRpc(uid, method, params = {}, timeout = 15000) {
  let session;
  let timer;
  try {
    let settle;
    const responsePromise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    // A call abandoned before its answer (the socket was missing) must not leave a timer that
    // rejects later: unhandled, it killed the process with exit 1 after the caller had moved on.
    responsePromise.catch(() => {});
    timer = setTimeout(() => settle.reject(timedOut(timeout, method)), timeout);
    session = await openTransportSession(uid, message => {
        if (String(message.id) !== "1" || !["result", "error"].includes(message.type)) return;
        clearTimeout(timer);
        if (message.type === "error") settle.reject(rpcErrorFromFrame(message.error));
        else settle.resolve(message.result);
      }, error => { if (error) settle.reject(error); });
    session.send({ v: 1, type: "request", id: 1, method, params, ...(ACTOR_CONTEXT ? { context: withActor() } : {}) });
    return await responsePromise;
  } finally {
    clearTimeout(timer);
    session?.close();
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// ─── RPC command group ────────────────────────────────────────────────────────










// os-cfg rpc call <Method.name> [params-json]

// os-cfg rpc events [--uid N] [--filter topic]

// os-cfg rpc shell [--uid N]

// os-cfg rpc transpile [paths...]

// ─── Memory Diagnostic Command ──────────────────────────────────────────────
/**
 * Read a single integer value from /proc/<pid>/smaps_rollup for a given field.
 * Returns value in kibibytes, or 0 on error (process may have exited).
 */
function readSmapsField(pid, field) {
  try {
    const data = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const match = data.match(new RegExp(`^${field}:\\s*(\\d+)\\s*kB`, 'm'));
    return match ? parseInt(match[1], 10) : 0;
  } catch { return 0; }
}

function readProcFile(pid, name) {
  try { return readFileSync(`/proc/${pid}/${name}`, 'utf8'); }
  catch { return ''; }
}



/**
 * Classify a process into one of our logical groups based on its cmdline/comm.
 * Returns { group, label, pid, pss, swap } or null if it should be skipped.
 */
function classifyProcess(pid) {
  const cmdline = readProcFile(pid, 'cmdline').replace(/\0/g, ' ').trim();
  const comm = readProcFile(pid, 'comm').trim();
  if (!cmdline && !comm) return null;

  const pss  = readSmapsField(pid, 'Pss');
  const swap = readSmapsField(pid, 'SwapPss');
  if (pss === 0 && swap === 0) return null;

  // WebKitWebProcess renderers (one per WebView by default)
  if (comm === 'WebKitWebProces' && !cmdline.includes('bwrap')) {
    // Parse the parent PID to label which shell spawned it
    const statData = readProcFile(pid, 'stat');
    const ppid = statData ? parseInt(statData.split(' ')[3], 10) : 0;
    return { group: 'webkit_renderer', label: `WebKitWebProcess (ppid=${ppid})`, pid, pss, swap };
  }

  // WebKitNetworkProcess
  if (comm === 'WebKitNetworkPr' || cmdline.includes('WebKitNetworkProcess')) {
    return { group: 'webkit_network', label: `WebKitNetworkProcess`, pid, pss, swap };
  }

  // Our native shell binary (cmdline may just be 'shell' without full path)
  if (comm === 'shell') {
    const isAppHost   = cmdline.includes('--app-host');
    const isLoginMode = cmdline.includes('--login-mode');
    const group = isAppHost ? 'app_host' : 'desktop_shell';
    const label = isAppHost
      ? 'shell --app-host'
      : isLoginMode
        ? 'shell --login-mode (greeter)'
        : 'shell (desktop)';
    return { group, label, pid, pss, swap };
  }

  // appmage-pty-helper
  if (comm === 'appmage-pty-hel' || cmdline.includes('appmage-pty-helper')) {
    return { group: 'pty_helper', label: `appmage-pty-helper`, pid, pss, swap };
  }

  // Bun session runtimes
  if (comm === 'bun' && cmdline.includes('user-session-server')) {
    if (cmdline.includes('gateway')) {
      return { group: 'bun_gateway', label: `bun (gateway)`, pid, pss, swap };
    }
    if (cmdline.includes('runtime.sock') || cmdline.includes('session/main')) {
      return { group: 'bun_session', label: `bun (session-server uid=${pid})`, pid, pss, swap };
    }
    return { group: 'bun_other', label: `bun (${cmdline.slice(0, 60)})`, pid, pss, swap };
  }

  // Compositor
  if (comm === 'wayfire') {
    return { group: 'compositor', label: `wayfire (compositor)`, pid, pss, swap };
  }

  // Portal and desktop integration helpers
  if (comm === 'xdg-desktop-por' || cmdline.includes('xdg-desktop-portal')) {
    return { group: 'portal', label: `xdg-desktop-portal`, pid, pss, swap };
  }

  // System services we care about
  if (['wireplumber', 'pipewire', 'pipewire-pulse'].includes(comm)) {
    return { group: 'audio', label: comm, pid, pss, swap };
  }
  if (comm === 'systemd-journal') return { group: 'system', label: 'systemd-journald', pid, pss, swap };

  // Ignore kernel threads, short-lived processes, etc.
  return null;
}

/** Format kibibytes as a human-readable string */
function fmtKiB(kb) {
  if (kb < 1024) return `${kb} KiB`;
  if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)} MiB`;
  return `${(kb / 1024 / 1024).toFixed(2)} GiB`;
}

/** Take a full memory snapshot, returning grouped process data */
function takeMemSnapshot() {
  const pids = readdirSync('/proc').filter(x => /^\d+$/.test(x)).map(Number);
  const results = pids.map(classifyProcess).filter(Boolean);

  const ORDER = [
    'desktop_shell', 'app_host', 'webkit_renderer', 'webkit_network',
    'pty_helper', 'bun_gateway', 'bun_session', 'bun_other',
    'compositor', 'portal', 'audio', 'system'
  ];
  results.sort((a, b) => {
    const ai = ORDER.indexOf(a.group), bi = ORDER.indexOf(b.group);
    if (ai !== bi) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return b.pss - a.pss;
  });

  return results;
}

function printMemSnapshot(procs, opts = {}) {
  const c = {
    h: '\x1b[1;36m', g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m',
    m: '\x1b[35m', d: '\x1b[2m', bold: '\x1b[1m', rst: '\x1b[0m',
  };

  const groupTitles = {
    desktop_shell:   'Desktop Shell (native GTK/WebKit host)',
    app_host:        'App Host (shared built-in app renderer)',
    webkit_renderer: 'WebKit Renderer Processes (one per WebView)',
    webkit_network:  'WebKit Network Process',
    pty_helper:      'PTY Helper (terminal sessions)',
    bun_gateway:     'AppMageOS Gateway Service (bun)',
    bun_session:     'AppMageOS Session Server (bun)',
    bun_other:       'Other Bun Processes',
    compositor:      'Wayland Compositor (wayfire)',
    portal:          'XDG Desktop Portals',
    audio:           'Audio System (pipewire/wireplumber)',
    system:          'System Services',
  };

  const groups = {};
  for (const p of procs) {
    if (!groups[p.group]) groups[p.group] = [];
    groups[p.group].push(p);
  }

  let grandTotal = 0;
  let wkTotal = 0;

  print(`\n${c.h}╔═══════════════════════════════════════════════════════════╗`);
  print(`║         AppMageOS Memory Diagnostic  (PSS, not RSS)       ║`);
  print(`╚═══════════════════════════════════════════════════════════╝${c.rst}`);
  print(`${c.d}  PSS = Proportional Set Size: shared pages counted proportionally.`);
  print(`  This is the most accurate measure of actual RAM consumed.${c.rst}\n`);

  const ORDER = [
    'desktop_shell', 'app_host', 'webkit_renderer', 'webkit_network',
    'pty_helper', 'bun_gateway', 'bun_session', 'bun_other',
    'compositor', 'portal', 'audio', 'system'
  ];

  for (const grp of ORDER) {
    if (!groups[grp]) continue;
    const items = groups[grp];
    const groupSum = items.reduce((s, p) => s + p.pss, 0);
    grandTotal += groupSum;
    if (grp === 'webkit_renderer') wkTotal = groupSum;

    const title = groupTitles[grp] || grp;
    const isHeavy = groupSum > 100 * 1024;
    const sumColor = isHeavy ? c.r : c.g;

    print(`${c.bold}  ── ${title}${c.rst}`);
    print(`${c.d}  ${'─'.repeat(60)}${c.rst}`);

    for (const p of items) {
      const pssStr = fmtKiB(p.pss).padStart(12);
      const swapStr = p.swap > 0 ? `${c.y} +${fmtKiB(p.swap)} swap${c.rst}` : '';
      const pidStr = `[${p.pid}]`.padEnd(8);
      print(`  ${c.d}${pidStr}${c.rst} ${p.label.padEnd(42)} ${c.g}${pssStr}${c.rst}${swapStr}`);
    }

    const countNote = items.length > 1 ? ` (×${items.length} processes)` : '';
    print(`  ${' '.repeat(8)} ${'Subtotal'.padEnd(42)} ${sumColor}${fmtKiB(groupSum).padStart(12)}${c.rst}${c.d}${countNote}${c.rst}`);

    if (grp === 'webkit_renderer') {
      const perView = items.length > 0 ? Math.round(groupSum / items.length) : 0;
      print(`${c.d}  → ~${fmtKiB(perView)} PSS per WebView renderer (${items.length} active)${c.rst}`);
    }

    print('');
  }

  print(`${c.h}${'─'.repeat(65)}`);
  print(`  TOTAL AppMageOS Runtime PSS:  ${fmtKiB(grandTotal).padStart(14)}`);
  print(`${'─'.repeat(65)}${c.rst}`);

  if (wkTotal > 0) {
    const pct = ((wkTotal / grandTotal) * 100).toFixed(1);
    print(`\n${c.y}  ⚡ WebKit renderers account for ${fmtKiB(wkTotal)} (${pct}% of total PSS).${c.rst}`);
    print(`${c.d}  Each WebView spawns an isolated renderer process. This is WebKit's`);
    print(`  process-per-origin security model — expected behavior.${c.rst}`);
    print(`${c.d}  To reduce this, fewer concurrent open tabs/windows = fewer renderers.${c.rst}`);
  }

  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  print(`\n${c.d}  Snapshot taken at ${ts} UTC${c.rst}\n`);
}


// os-cfg mem snapshot

// os-cfg mem watch

// os-cfg mem diff <baseline.json>

// Register Online Accounts commands
// ─── Accounts: the commands are one definition (cli/accounts.js); here, the terminal's own parts ───
async function readSecureCredential(promptText = "Enter credential: ", useStdin = false) {
  if (useStdin || !process.stdin.isTTY) {
    return new Promise((resolve, reject) => {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => { data += chunk; });
      process.stdin.on("end", () => { resolve(data.trim()); });
      process.stdin.on("error", reject);
    });
  }

  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout
    });
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const oldRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    let secret = "";

    const onData = (char) => {
      const c = char.toString();
      if (c === "\n" || c === "\r" || c === "\u0004") {
        stdin.removeListener("data", onData);
        stdin.setRawMode?.(oldRaw);
        process.stdout.write("\n");
        rl.close();
        resolve(secret.trim());
      } else if (c === "\u0003") {
        stdin.removeListener("data", onData);
        stdin.setRawMode?.(oldRaw);
        process.stdout.write("\n");
        process.exit(130);
      } else if (c === "\u0008" || c === "\x7f") {
        if (secret.length > 0) {
          secret = secret.slice(0, -1);
          process.stdout.write("\b \b");
        }
      } else {
        secret += c;
        process.stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

const ACCOUNTS_PRINT = {
  'accounts providers list': (list) => {
    if (!Array.isArray(list) || list.length === 0) return print("No account providers found matching criteria.");
    print(`${'ID'.padEnd(18)} ${'Name'.padEnd(24)} ${'Category'.padEnd(22)} ${'Auth Mode'.padEnd(16)} ${'Capabilities'}`);
    print('─'.repeat(110));
    list.forEach(p => print(`${(p.id || '').padEnd(18)} ${(p.name || '').padEnd(24)} ${(p.category || '').padEnd(22)} ${(p.authMode || '').padEnd(16)} ${(p.capabilities || []).join(", ")}`));
  },
  'accounts providers show': (p) => {
    print(`\x1b[1;36mProvider: ${p.name} (${p.id})\x1b[0m`);
    print(`Category:     ${p.category}`);
    print(`Auth Mode:    ${p.authMode}`);
    print(`Services:     ${(p.supportedServices || []).join(', ')}`);
    print(`Capabilities: ${(p.capabilities || []).join(', ')}`);
    if (p.authSpec) {
      print(`Auth Type:    ${p.authSpec.type}`);
      if (p.authSpec.fields) print(`Fields:       ${p.authSpec.fields.map(f => f.name + (f.required ? '*' : '')).join(', ')}`);
    }
  },
  'accounts list': (res) => {
    if (!Array.isArray(res) || res.length === 0) return print("No online accounts configured matching criteria.");
    print(`${'ID'.padEnd(28)} ${'Provider'.padEnd(16)} ${'Label'.padEnd(24)} ${'Scope'.padEnd(8)} ${'Auth Mode'.padEnd(14)} ${'Health'.padEnd(14)} ${'Agent Use'}`);
    print('─'.repeat(120));
    res.forEach(a => {
      const name = a.label || a.displayName || a.username || "Account";
      const healthColored = a.health === "connected" ? "\x1b[32mconnected\x1b[0m" : (a.health === "paused" ? "\x1b[33mpaused\x1b[0m" : `\x1b[31m${a.health || "action_req"}\x1b[0m`);
      const agentColored = a.agentAccess?.enabled ? "\x1b[32menabled\x1b[0m" : "\x1b[90mdisabled\x1b[0m";
      print(`${(a.id || '').padEnd(28)} ${(a.providerId || '').padEnd(16)} ${name.padEnd(24)} ${(a.scope || 'user').padEnd(8)} ${(a.authMode || '').padEnd(14)} ${healthColored.padEnd(23)} ${agentColored}`);
    });
  },
  'accounts show': (a, input) => {
    if (!a) { printError(`\x1b[31mError: Account ${input.id} not found.\x1b[0m`); process.exitCode = 1; return; }
    print(`\x1b[1;36mOnline Account: ${a.label || a.id}\x1b[0m`);
    print(`ID:           ${a.id}`);
    print(`Provider:     ${a.providerId} (${a.providerName || a.providerId})`);
    print(`Scope:        ${a.scope}`);
    print(`Owner:        ${a.ownerId}`);
    print(`Auth Mode:    ${a.authMode}`);
    print(`Health:       ${a.health} ${a.statusMessage ? `(${a.statusMessage})` : ''}`);
    print(`Capabilities: ${(a.capabilities || []).join(', ')}`);
    print(`Agent Use:    ${a.agentAccess?.enabled ? 'enabled' : 'disabled'} [services: ${(a.agentAccess?.services || []).join(', ')}]`);
    if (a.services) {
      print(`Services:`);
      for (const [sName, sCfg] of Object.entries(a.services)) print(`  - ${sName}: ${sCfg.enabled ? '\x1b[32menabled\x1b[0m' : '\x1b[90mdisabled\x1b[0m'}`);
    }
    if (a.config && Object.keys(a.config).length > 0) print(`Config:       ${JSON.stringify(a.config)}`);
  },
  'accounts status': (st) => {
    print(`Account:       ${st.label} (${st.id})`);
    print(`Health:        ${st.health}`);
    print(`Paused:        ${st.paused ? 'yes' : 'no'}`);
    print(`Last Sync:     ${st.lastSyncTime || 'never'}`);
    print(`Last Updated:  ${st.updatedAt || 'never'}`);
  },
  'accounts health': (probe) => {
    print(`Live Health:  ${probe.healthy ? '\x1b[32mHEALTHY (connected)\x1b[0m' : `\x1b[31mUNHEALTHY (${probe.status || 'action_required'})\x1b[0m`}`);
    if (probe.message) print(`Message:      ${probe.message}`);
    if (probe.latencyMs !== undefined) print(`Latency:      ${probe.latencyMs}ms`);
    if (probe.services) {
      print(`Services:`);
      for (const [sName, sHealth] of Object.entries(probe.services)) print(`  - ${sName.padEnd(14)} ${sHealth.healthy ? '\x1b[32mhealthy\x1b[0m' : `\x1b[31m${sHealth.status || 'error'}\x1b[0m`}`);
    }
  },
  'accounts test': (probe) => print(probe.healthy ? `\x1b[32mConnection successful (latency: ${probe.latencyMs || 0}ms).\x1b[0m` : `\x1b[31mConnection test failed: ${probe.message || probe.status || 'unknown'}\x1b[0m`),
  'accounts pause': (_r, input) => print(`\x1b[33mAccount ${input.id} is now paused.\x1b[0m`),
  'accounts resume': (_r, input) => print(`\x1b[32mAccount ${input.id} resumed successfully.\x1b[0m`),
  'accounts sync': (r, input) => {
    if (r.success) print(r.status === 'running' ? `Account ${input.id} is still syncing.` : `\x1b[32mAccount ${input.id} synced.\x1b[0m`);
    else { print(`\x1b[31mAccount ${input.id} was not synced (${r.reason || 'failed'}).\x1b[0m`); process.exitCode = 1; }
    for (const [name, outcome] of Object.entries(r.services || {})) print(`  - ${name.padEnd(14)} ${outcome}`);
  },
  'accounts remove': (_r, input) => print(`\x1b[32mAccount ${input.id} removed successfully.\x1b[0m`),
  'accounts services list': (services) => {
    print(`${'Service'.padEnd(20)} ${'Status'.padEnd(14)} ${'Sync Interval'}`);
    print('─'.repeat(55));
    for (const [sName, sCfg] of Object.entries(services || {})) print(`${sName.padEnd(20)} ${(sCfg.enabled ? '\x1b[32menabled\x1b[0m' : '\x1b[90mdisabled\x1b[0m').padEnd(23)} ${sCfg.syncIntervalMinutes || 15}m`);
  },
  'accounts services enable': (_r, input) => print(`\x1b[32mService '${input.service}' enabled on account ${input.id}.\x1b[0m`),
  'accounts services disable': (_r, input) => print(`\x1b[33mService '${input.service}' disabled on account ${input.id}.\x1b[0m`),
  'accounts agent-use show': (access) => {
    print(`Agent Use:    ${access.enabled ? '\x1b[32mENABLED\x1b[0m' : '\x1b[31mDISABLED\x1b[0m'}`);
    print(`Services:     ${(access.services || []).join(', ') || 'none'}`);
  },
  'accounts defaults list': (res) => {
    if (!res || Object.keys(res).length === 0) return print("No service-scoped default accounts configured.");
    print(`${'Service'.padEnd(20)} ${'Default Account ID'}`);
    print('─'.repeat(55));
    for (const [srv, accId] of Object.entries(res)) print(`${srv.padEnd(20)} ${accId}`);
  },
  'accounts defaults set': (_r, input) => print(`\x1b[32mDefault for service '${input.service}' set to ${input.accountId}.\x1b[0m`),
  'accounts defaults clear': (_r, input) => print(`\x1b[33mDefault for service '${input.service}' cleared.\x1b[0m`),
  'accounts assignments list': (st) => {
    print(`Account:        ${st.accountId}`);
    print(`Scope:          ${st.scope}`);
    print(`Owner:          ${st.ownerId}`);
    print(`Availability:   ${st.assignedScope}`);
  },
};
// authenticate / reauthenticate answer with an OAuth flow (an authorization URL) or a connection probe.
ACCOUNTS_PRINT['accounts authenticate'] = (r) => (r?.authUrl
  ? (print(`\x1b[1;36mOAuth Authorization URL:\x1b[0m\n${r.authUrl}`), print(`Open the above URL in your browser to complete authentication.`))
  : print(`Connection status: ${r?.healthy ? '\x1b[32mCONNECTED\x1b[0m' : '\x1b[31mACTION REQUIRED\x1b[0m'}`));
ACCOUNTS_PRINT['accounts reauthenticate'] = (r) => (r?.authUrl
  ? print(`\x1b[1;36mRe-Authorization URL:\x1b[0m\n${r.authUrl}`)
  : print(`Status after check: ${r?.healthy ? '\x1b[32mCONNECTED\x1b[0m' : '\x1b[31mFAILED\x1b[0m'}`));

const setAgentUse = (enabled) => async ({ options, input }) => {
  const services = enabled ? (options.services ? options.services.split(',').map(s => s.trim()) : undefined) : [];
  const res = await callRpc('AccountRpc.setAgentAccess', { accountId: input.id, agentAccess: { enabled, services } });
  if (options.json) print(JSON.stringify(res, null, 2));
  else if (enabled) print(`\x1b[32mAI Agent access enabled on account ${input.id}.\x1b[0m`);
  else print(`\x1b[33mAI Agent access disabled on account ${input.id}.\x1b[0m`);
};

const ACCOUNTS_ACTIONS = {
  'accounts add': ({ options }) => (async (options) => {
    const provider = await callRpc('AccountRpc.getProvider', { providerId: options.provider });
    let credentials = null;

    if (provider.authMode === 'api_key') {
      let apiKey = '';
      if (options.stdin || !process.stdin.isTTY) {
        apiKey = await readSecureCredential('', true);
      } else {
        apiKey = await readSecureCredential(`Enter API Key for ${provider.name}: `);
      }
      credentials = { apiKey };
    } else if (provider.authMode === 'credentials') {
      if (options.stdin || !process.stdin.isTTY) {
        const raw = await readSecureCredential('', true);
        try {
          credentials = JSON.parse(raw);
        } catch {
          credentials = { secret: raw };
        }
      } else {
        credentials = {};
        for (const field of (provider.authSpec?.fields || [])) {
          const val = await readSecureCredential(`${field.label || field.name}: `);
          credentials[field.name] = val;
        }
      }
    }

    let config = {};
    if (options.config) {
      try {
        config = JSON.parse(options.config);
      } catch {
        if (existsSync(options.config)) {
          config = JSON.parse(readFileSync(options.config, 'utf8'));
        }
      }
    }

    const agentAccess = {
      enabled: options.agentUseEnabled !== 'false',
      services: options.agentUseServices ? options.agentUseServices.split(',').map(s => s.trim()) : undefined
    };

    const payload = {
      providerId: options.provider,
      scope: options.scope,
      label: options.label,
      credentials,
      config,
      agentAccess
    };

    const created = await callRpc('AccountRpc.addAccount', payload);
    if (options.json) {
      print(JSON.stringify(created, null, 2));
      return;
    }
    print(`\x1b[32mSuccessfully added account ${created.id} (${created.label || created.providerId}).\x1b[0m`);
  })(options),
  'accounts provision': ({ options }) => (async (options) => {
    let plan;
    try {
      plan = JSON.parse(await readFile(options.file, 'utf8'));
    } catch (err) {
      printError(`Cannot read plan ${options.file}: ${err.message}`);
      process.exit(1);
    }
    const report = { accounts: [], defaults: [], routing: [], settings: [] };
    const accountByProvider = {};
    for (const entry of plan.accounts || []) {
      if (entry?.provider && entry.credentials && typeof entry.credentials === 'object') {
        const r = await provisionCredentialAccount(entry, callRpc);
        accountByProvider[entry.provider] = r.accountId;
        if (entry.cloudDrive) {
          try { r.cloudDrive = await provisionCloudDrive(entry, r.accountId, callRpcOrThrow, process.getuid?.()); }
          catch (err) { r.cloudDrive = { action: 'failed', reason: err.message }; }
        }
        report.accounts.push(r);
        continue;
      }
      if (!entry?.provider || !entry?.apiKey) { report.accounts.push({ provider: entry?.provider ?? null, action: 'skipped', reason: 'provider and apiKey (or credentials) are required' }); continue; }
      const r = await callRpc('AccountRpc.upsertApiKeyAccount', { providerId: entry.provider, apiKey: entry.apiKey, ...(entry.label ? { label: entry.label } : {}) });
      accountByProvider[entry.provider] = r.account?.id;
      report.accounts.push({ provider: entry.provider, action: r.action, accountId: r.account?.id, health: r.account?.health });
    }
    for (const [service, provider] of Object.entries(plan.defaults || {})) {
      let accountId = accountByProvider[provider];
      if (!accountId) {
        const list = await callRpc('AccountRpc.listAccounts', {});
        accountId = (Array.isArray(list) ? list : list?.accounts || []).find(a => a.providerId === provider)?.id;
      }
      if (!accountId) { report.defaults.push({ service, provider, action: 'skipped', reason: 'no account for provider' }); continue; }
      await callRpc('AccountRpc.setDefault', { service, accountId });
      report.defaults.push({ service, provider, accountId, action: 'set' });
    }
    const routing = {};
    for (const [activity, route] of Object.entries(plan.routing || {})) {
      routing[activity] = route?.provider
        ? { mode: 'fixed', backendId: route.provider, model: route.model ?? null, ...(route.voice ? { voice: route.voice } : {}) }
        : { mode: 'auto', backendId: null, model: null };
      report.routing.push({ activity, ...routing[activity] });
    }
    const assistant = plan.assistant && typeof plan.assistant === 'object' ? plan.assistant : {};
    if (Object.keys(routing).length || Object.keys(assistant).length) {
      const wanted = { ...assistant, ...(plan.assistantEnabled === false ? {} : { enabled: true }), routing };
      report.settings.push(...await provisionAssistantSettings(wanted, callRpcOrThrow).catch(endOnRpcError));
    }
    for (const [name, values] of Object.entries(plan.settings || {})) {
      let current = {};
      try {
        const uid = resolveUid(process.env.APPMAGE_UID || String(process.getuid?.() || 1000));
        current = (await callDirectSessionRpc(uid, 'OSConfigurationRpc.getSettings', { name })) || {};
      } catch { current = {}; }
      const merged = { ...(current && typeof current === 'object' ? current : {}) };
      for (const [k, v] of Object.entries(values || {})) merged[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(merged[k] || {}), ...v } : v;
      await callRpc('OSConfigurationRpc.saveSettings', { name, settings: merged });
      report.settings.push({ name, keys: Object.keys(values || {}) });
    }
    if (options.json) { print(JSON.stringify(report, null, 2)); return; }
    for (const a of report.accounts) print(`account  ${a.provider.padEnd(10)} ${a.action}${a.accountId ? `  ${a.accountId}` : ''}${a.reason ? `  (${a.reason})` : ''}`);
    for (const a of report.accounts) if (a.cloudDrive) print(`drive    ${String(a.cloudDrive.drive ?? '').padEnd(10)} ${a.cloudDrive.action}${a.cloudDrive.state ? `  ${a.cloudDrive.state}` : ''}${a.cloudDrive.reason ? `  (${a.cloudDrive.reason})` : ''}`);
    for (const d of report.defaults) print(`default  ${d.service.padEnd(10)} ${d.provider} ${d.action}`);
    for (const r of report.routing) print(`route    ${r.activity.padEnd(14)} ${r.mode === 'fixed' ? `${r.backendId} ${r.model ?? ''}${r.voice ? ` voice=${r.voice}` : ''}` : 'auto'}`);
    for (const st of report.settings) print(`settings ${st.name}: ${st.keys.join(', ')}${st.action ? `  ${st.action}` : ''}${st.reason ? `  (${st.reason})` : ''}`);
  })(options),
  'accounts agent-use enable': setAgentUse(true),
  'accounts agent-use disable': setAgentUse(false),
};

// Register Contacts commands
// contacts (cli/contacts.js): how its results read in a terminal.
const printContacts = (value, options = {}) => {
  if (options.json) {
    print(JSON.stringify(value, null, 2));
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      print("No contacts found.");
      return;
    }
    print(`${'ID'.padEnd(24)} ${'Name'.padEnd(25)} ${'Phone'.padEnd(18)} ${'Email'.padEnd(25)} ${'Organization'}`);
    print('─'.repeat(100));
    value.forEach(c => {
      const p = c.phones?.[0]?.value || "";
      const e = c.emails?.[0]?.value || "";
      const o = c.organizations?.[0]?.name || "";
      print(`${(c.id || "").padEnd(24)} ${(c.displayName || "").padEnd(25)} ${p.padEnd(18)} ${e.padEnd(25)} ${o}`);
    });
  } else {
    print(JSON.stringify(value, null, 2));
  }
};

const printRoutes = (routes, options = {}) => {
  if (options.json) {
    print(JSON.stringify(routes, null, 2));
    return;
  }
  if (!Array.isArray(routes) || routes.length === 0) {
    print("No communication routes found for this contact.");
    return;
  }
  print(`${'Channel'.padEnd(16)} ${'Action'.padEnd(12)} ${'Address'.padEnd(30)} ${'Label'}`);
  print('─'.repeat(75));
  routes.forEach(r => {
    print(`${(r.channel || "").padEnd(16)} ${(r.action || "").padEnd(12)} ${(r.address || "").padEnd(30)} ${r.label || ""}`);
  });
};
const CONTACTS_PRINT = {
  'contacts list': (data) => printContacts(data?.contacts ?? data),
  'contacts favorites': (data) => printContacts(data?.contacts ?? data),
  'contacts search': (data) => printContacts(data),
  'contacts get': (data) => printContacts(data),
  'contacts routes': (data) => printRoutes(data),
  'contacts create': (data) => print(`\x1b[32mContact '${data.displayName}' created with ID ${data.id}\x1b[0m`),
  'contacts delete': (_data, input) => print(`\x1b[32mContact ${input.contactId} deleted successfully.\x1b[0m`),
  'contacts sources': (res) => {
    if (!Array.isArray(res) || res.length === 0) return print("No contact sources configured.");
    print(`${'ID'.padEnd(28)} ${'Type'.padEnd(12)} ${'Name'.padEnd(28)} ${'Status'}`);
    print('─'.repeat(75));
    res.forEach(s => print(`${(s.id || "").padEnd(28)} ${(s.providerType || "").padEnd(12)} ${(s.displayName || "").padEnd(28)} ${s.syncStatus || "healthy"}`));
  },
  'contacts sync': (res) => (res?.success ? print(`\x1b[32mContacts synchronization completed successfully.\x1b[0m`)
    : printError(`\x1b[31mSync failed: ${res?.error || res?.message || "Unknown error"}\x1b[0m`)),
  'contacts resync': () => print(`\x1b[32mLocal contacts rebuilt successfully.\x1b[0m`),
};

// Register Calendar commands (§126)
// calendar (cli/calendar.js): how its results read in a terminal.
const printEvents = (events, options = {}) => {
  if (options.json) {
    print(JSON.stringify(events, null, 2));
    return;
  }
  if (Array.isArray(events)) {
    if (events.length === 0) {
      print("No events found.");
      return;
    }
    print(`${'ID'.padEnd(38)} ${'Date/Time'.padEnd(26)} ${'Title'.padEnd(30)} ${'Location'}`);
    print('─'.repeat(110));
    events.forEach(e => {
      const timeStr = e.allDay ? `${e.startDate || ""} (All-Day)` : (e.startAtUtc ? new Date(e.startAtUtc).toLocaleString() : "");
      print(`${(e.occurrenceId || e.id || "").padEnd(38)} ${timeStr.padEnd(26)} ${(e.title || "(Untitled)").padEnd(30)} ${e.location || ""}`);
    });
  } else {
    print(JSON.stringify(events, null, 2));
  }
};
const CALENDAR_PRINT = {
  'calendar today': (data) => printEvents(data), 'calendar tomorrow': (data) => printEvents(data), 'calendar range': (data) => printEvents(data),
  'calendar upcoming': (data) => printEvents(data), 'calendar search': (data) => printEvents(data), 'calendar get': (data) => printEvents(data),
  'calendar list': (res) => {
    if (!Array.isArray(res) || res.length === 0) return print("No calendars found.");
    print(`${'ID'.padEnd(38)} ${'Type'.padEnd(10)} ${'Name'.padEnd(26)} ${'Visible'.padEnd(10)} ${'Role'}`);
    print('─'.repeat(95));
    res.forEach(c => print(`${(c.id || "").padEnd(38)} ${(c.providerType || "local").padEnd(10)} ${(c.name || "").padEnd(26)} ${(c.isVisible ? "yes" : "no").padEnd(10)} ${c.accessRole || "owner"}`));
  },
  'calendar create': (res) => print(`\x1b[32mEvent created:\x1b[0m ${res.title} (ID: ${res.id})`),
  'calendar remind': (res) => print(`\x1b[32mReminder set:\x1b[0m ${res.title} (ID: ${res.id})`),
  'calendar update': (res) => print(`\x1b[32mEvent updated:\x1b[0m ${res.title} (ID: ${res.id})`),
  'calendar delete': (_res, input) => print(`\x1b[32mEvent deleted:\x1b[0m ${input.eventId}`),
  'calendar respond': (_res, input) => print(`\x1b[32mResponse updated to:\x1b[0m ${input.response}`),
  'calendar delete-cal': (_res, input) => print(`\x1b[32mCalendar deleted:\x1b[0m ${input.calendarId}`),
  'calendar sync': () => print(`\x1b[32mCalendar synchronization completed successfully.\x1b[0m`),
};

// Register Unified Chat commands (§127)
// chat (cli/chat.js): how its results read in a terminal.
const CHAT_PRINT = {
  'chat list': (res) => {
    if (!res || res.length === 0) {
      print("No conversations found.");
      return;
    }
    print(`\n\x1b[1m=== Unified Chat Conversations (${res.length}) ===\x1b[0m\n`);
    res.forEach(c => {
      const unreadBadge = c.unreadCount > 0 ? `\x1b[31m[${c.unreadCount} unread]\x1b[0m ` : '';
      const pin = c.isPinned ? `📌 ` : '';
      print(`${pin}\x1b[36m${c.id}\x1b[0m | \x1b[1m${c.title || '(Untitled)'}\x1b[0m ${unreadBadge}`);
      print(`  Preview: \x1b[90m${c.lastMessagePreview || 'No messages'}\x1b[0m | \x1b[90m${c.lastActivityAt || ''}\x1b[0m\n`);
    });
  },
  'chat messages': (res) => {
    if (!res || res.length === 0) {
      print("No messages in this conversation.");
      return;
    }
    print(`\n\x1b[1m=== Message Stream (${res.length} messages) ===\x1b[0m\n`);
    res.forEach(m => {
      const sender = m.isFromSelf ? '\x1b[32mMe\x1b[0m' : `\x1b[34m${m.senderName || 'Contact'}\x1b[0m`;
      const time = new Date(m.sentAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
      const text = m.parts?.map(p => p.textContent || `[${p.kind}]`).join(' ') || '';
      print(`[${time}] ${sender}: ${text}`);
    });
    print("");
  },
  'chat search': (res) => {
    if (!res || res.length === 0) {
      print("No matching messages found.");
      return;
    }
    print(`\n\x1b[1m=== Search Results (${res.length}) ===\x1b[0m\n`);
    res.forEach(r => {
      print(`\x1b[36m${r.conversationTitle || 'Chat'}\x1b[0m | \x1b[1m${r.senderName || 'Contact'}\x1b[0m: ${r.textContent}`);
      print(`  \x1b[90mID: ${r.messageId} | Conv: ${r.conversationId}\x1b[0m\n`);
    });
  },
  'chat send': (res) => print(`\x1b[32mMessage sent successfully!\x1b[0m ID: ${res.id}`),
  'chat resync': () => print(`\x1b[32mLocal chat cache rebuilt successfully.\x1b[0m`),
};

// media (cli/media.js): how its results read in a terminal. `media status` is what plays now
// (any app); the library summary os-cfg's status used to print is `media history`.
const MEDIA_PRINT = {
  'media history': (res) => {
    print(`\n\x1b[1m=== AppMageOS Media Status ===\x1b[0m\n`);
    print(`\x1b[36mRecent Songs Indexed:\x1b[0m ${res.recentSongs?.length || 0}`);
    print(`\x1b[36mRecent Albums:\x1b[0m ${res.recentAlbums?.length || 0}`);
    print(`\x1b[36mContinue Watching Videos:\x1b[0m ${res.continueWatching?.length || 0}`);
    print(`\x1b[36mRadio Favorites:\x1b[0m ${res.radioFavorites?.length || 0}\n`);

    if (res.continueWatching?.length > 0) {
      print(`\x1b[1mContinue Watching:\x1b[0m`);
      res.continueWatching.forEach(item => {
        print(`  - \x1b[33m${item.title}\x1b[0m (${item.progressPercent}% - ${Math.round(item.position)}s / ${Math.round(item.duration)}s)`);
      });
      print("");
    }
  },
  'media scan': (res) => print(`\x1b[32mScan complete!\x1b[0m Indexed: ${res?.totalIndexed || 0} items.`),
  'media radio': (data, input) => {
    const stations = Array.isArray(data) ? data : data?.popular || [];
    const options = { limit: input.limit ?? 10 };
    print(`\n\x1b[1m=== Radio Stations (${stations.length}) ===\x1b[0m\n`);
    stations.slice(0, parseInt(options.limit, 10)).forEach((s, idx) => {
      print(`\x1b[35m[${idx + 1}]\x1b[0m \x1b[1m${s.name}\x1b[0m (${s.country || 'Global'} - ${s.codec || 'MP3'} ${s.bitrate || 128}kbps)`);
      print(`    \x1b[90mTags: ${s.tags || 'General'} | UUID: ${s.stationuuid}\x1b[0m`);
    });
    print("");
  },
  'media playlists': (playlists) => {
    print(`\n\x1b[1m=== Custom Playlists (${playlists.length}) ===\x1b[0m\n`);
    playlists.forEach(pl => {
      print(`- \x1b[32m${pl.name}\x1b[0m (${pl.itemCount} tracks, ${Math.round(pl.duration / 60)} mins) [ID: ${pl.id}]`);
    });
    print("");
  },
};

// ── Phone / VoIP Commands ────────────────────────────────────────────
// Machines Subsystem CLI
// ─── Studio command group ───────────────────────────────────────────────────
// Thin 1:1 mapping onto StudioRpc (apps/studio). No logic lives here.
// Spark (the desktop avatar), directed: tours, demos and videos script it step by step.
// avatar (cli/avatar.js): each command is one controlAvatar call; os-cfg's --wait waits for it.
const avatar = async (params, options) => {
  // --wait: return when the avatar has finished (the line spoken, the glide arrived); exit 3 if it never did
  const waited = options.wait ? { wait: true, timeoutMs: Number(options.timeout ?? 60000) } : {};
  const r = await callRpc('AiAgentRpc.controlAvatar', { ...params, ...waited }, options.wait ? Number(options.timeout ?? 60000) + 5000 : undefined);
  if (options.json) print(JSON.stringify(r, null, 2));
  else if (r?.ok === false || r?.error) { printError(`avatar: ${r.error?.message ?? r.error ?? 'failed'}`); process.exitCode = 1; }
  else if (options.wait && r?.done === false) { printError('avatar: the action did not finish in time'); process.exitCode = 3; }
};
const AVATAR_ACTIONS = Object.fromEntries(['say', 'move', 'gesture', 'emotion', 'expression', 'show', 'hide', 'away']
  .map((name) => [`avatar ${name}`, ({ params, options }) => avatar(params, options)]));


// Operations that do real work (AI generation, probing, frame extraction) can outlast the 15 s default.
/** Polls a Studio generation job to completion and prints the asset (or the error). */
async function waitStudioGeneration(r, options) {
  if (!r?.ok) return;
  let job = r.data;
  while (['queued', 'running'].includes(job.status)) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    const s = await studioCall('renderStatus', { job: job.id }, {});
    if (!s.ok) return;
    job = s.data;
  }
  if (options.json) print(JSON.stringify(job, null, 2));
  else if (job.status === 'done') { print(`${job.result.id}\t${job.result.facts?.duration ?? '-'} s\t${job.result.media}`); for (const w of job.warnings ?? []) print(`warning: ${w}`); }
  else print(`${job.status}: ${job.error?.message ?? ''}`);
  if (job.status !== 'done') process.exitCode = 2;
}

/**
 * Waits for a Studio job (render, generation, capture stop) and answers it as an envelope: {ok, data: result} when
 * done, {ok: false, error} when it failed, was cancelled or did not finish within timeoutMs.
 */
async function waitStudioJob(job, { timeoutMs = 900000, intervalMs = 1500 } = {}) {
  const until = Date.now() + timeoutMs;
  while (['queued', 'running'].includes(job?.status)) {
    if (Date.now() > until) return { ok: false, error: { code: 'STUDIO_JOB_TIMEOUT', message: `job ${job.id} (${job.type || 'render'}) is still ${job.phase || job.status}; check it with os-cfg studio render status ${job.id}` }, data: job };
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    const s = await callRpc('StudioRpc.renderStatus', { job: job.id });
    if (!s?.ok) return s;
    job = s.data;
  }
  if (job?.status === 'done') return { ok: true, data: job.result, job };
  return { ok: false, error: job?.error ?? { code: 'STUDIO_JOB_FAILED', message: `job ${job?.status ?? 'unknown'}` }, data: job };
}

const STUDIO_SLOW_TIMEOUT_MS = { generateNarration: 300000, captureIndex: 300000, assetsImport: 120000, renderFrames: 120000, review: 240000, lint: 60000, captureStart: 45000, captureStop: 45000, cursorTrack: 60000, autoZoom: 60000, captionsPreview: 60000, captionsStyle: 60000, captionsSet: 60000, regionAdd: 60000, regionChange: 60000, regionRemove: 60000, regionMigrate: 60000, regionList: 60000, transitionSet: 60000, speedRamp: 900000, soundMusic: 300000, soundSfx: 120000, soundVoice: 180000, soundCheck: 300000, previewPlan: 120000, previewPrepare: 60000 };

async function studioCall(method, params, options = {}) {
  const envelope = await callRpc(`StudioRpc.${method}`, params, STUDIO_SLOW_TIMEOUT_MS[method]);
  if ((options.json || !envelope?.ok) && !(options.quiet && envelope?.ok)) print(JSON.stringify(envelope, null, 2));
  if (!envelope?.ok) process.exitCode = 2;
  return envelope;
}

/**
 * A queued Studio call that answered {pending, job} (StudioService.queuedJob, before the 30 s request deadline):
 * follow the job to its result, so the terminal sees the same outcome as a call that finished in time.
 */
async function studioFollowPending(method, params, options = {}) {
  const r = await studioCall(method, params, { ...options, json: false, quiet: true });
  if (!r?.ok || !r.data?.pending || !r.data.job) {
    if (r?.ok && options.json) print(JSON.stringify(r, null, 2));
    return r;
  }
  let job = r.data.job;
  if (!options.json) process.stderr.write(`waiting for job ${job.id} (${job.type}, behind other Studio work)\n`);
  while (['queued', 'running'].includes(job.status)) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const s = await studioCall('renderStatus', { job: job.id }, {});
    if (!s.ok) return s;
    job = s.data;
  }
  const out = job.status === 'done' ? { ...r, data: job.result } : { ...r, ok: false, error: job.error, data: job };
  if (options.json) print(JSON.stringify(out, null, 2));
  else if (!out.ok) print(`${job.status}: ${job.error?.message ?? ''}`);
  if (!out.ok) process.exitCode = 2;
  return out;
}

// The commands the Assistant's os tool shares (server/ai/commands/cli/studio.js): registered from
// that one definition, so `os studio <command>` and `os-cfg studio <command>` are the same command.
// Only how each result reads in a terminal lives here.
const STUDIO_PRINT = {
  capabilities: (d) => print(d),
  list: (d) => { for (const x of d) print(`${x.id}\t${x.kind}\t${x.renders} renders\t${x.title}`); },
  create: (d) => print(`created ${d.dir} (revision ${d.revision.slice(0, 12)})`),
  state: (d) => print(d),
  patch: (d) => { print(`revision ${d.revision.slice(0, 12)}`); for (const w of d.warnings) print(`warning: ${w}`); },
  undo: (d) => print(`revision ${d.revision.slice(0, 12)}`),
  history: (d) => { for (const h of d) print(`${h.seq}\t${h.at}\t${h.actor}\t${h.action}${h.note ? `\t${h.note}` : ''}`); },
  import: (d) => print(`${d.id}\t${d.kind}\t${d.facts.duration ?? '-'} s\t${d.media}`),
  narrate: (d) => {
    const v = d.facts.verified;
    print(`${d.id}\t${d.facts.duration ?? '-'} s\t${v ? (v.ok ? 'verified' : v.ok === false ? 'MISMATCH' : 'unverified') : '-'}\t${d.media}`);
    for (const w of d.warnings ?? []) print(`WARN  ${w}`);
    if (v?.ok === false) process.exitCode = 3;
  },
  plugins: (d) => { for (const p of d) print(`${p.id}\t${p.kind}\t${p.description}`); },
  plugin: (d) => print(d),
  brand: (d) => {
    for (const k of d.kits) print(`${k.id}\t${k.name}: ${Object.entries(k.colors).map(([n, v]) => `${n} ${v}`).join(', ')}; fonts ${k.fonts.display}/${k.fonts.text}; logo ${k.logo}`);
    print(`templates: ${d.templates.map(t => t.id).join(', ')}`);
    for (const c of d.captionStyles) print(`caption style ${c.id}\t${c.description}`);
  },
  lint: (d) => {
    for (const [id, f] of Object.entries(d.formats)) print(f.ok ? `${id}: ok, ${f.duration} s, ${f.layers} layers, ${f.audioClips} audio clips, ${f.captions} captions` : `${id}: cannot compile`);
    for (const e of d.errors) print(`error: ${e}`);
    for (const w of d.warnings) print(`warning: ${w}`);
    if (!d.ok) process.exitCode = 2;
  },
  captions: (d) => {
    for (const c of d.cues) print(`${c.start.toFixed(2).padStart(7)} - ${c.end.toFixed(2).padStart(7)}  ${c.text}`);
    const rep = d.report;
    print(`${rep.cues} cues (${d.template ?? 'no captions'}), shortest ${rep.shortest} s, ${rep.flickerGaps} flicker gaps, ${rep.tooFast.length} too fast to read`);
    for (const f of rep.tooFast) print(`too fast: ${f.at} s, ${f.cps} chars/s: ${f.text}`);
  },
  'captions-set': (d) => print(`captions from ${d.captions.from}${d.captions.burnIn ? ', burned in' : ', not burned in'} (revision ${d.revision})`),
  'sound library': (d) => {
    for (const s of [...d.builtin, ...d.local]) print(`${s.id}\t${s.kind}\t${s.license.id}\t${s.builtin ? 'built-in' : 'local'}\t${s.title}`);
    for (const s of d.rejected) print(`rejected\t${s.id ?? s.file}\t${s.problems.join('; ')}`);
    if (d.note) print(d.note);
  },
  jobs: (d) => { for (const j of d) print(`${j.id}\t${j.type ?? 'render'}\t${j.project}\t${j.status}\t${j.phase}\t${Math.round((j.fraction ?? 0) * 100)}%`); },
  cancel: (d) => print(`${d.id} ${d.status}`),
  'sound music': (d) => {
    if (d.proposed) { print(`${d.sound ?? d.asset}: ${d.loudness?.integrated} LUFS, would be levelled by ${d.gainDb} dB (${d.license?.id}); add --apply to place it`); return; }
    print(`${d.clip.id}: ${d.asset} (${d.license.id}) at ${d.gainDb} dB, ${d.placed ? `${d.placed.at}-${Math.round((d.placed.at + d.placed.duration) * 100) / 100} s` : 'not placed'}; ducks under ${d.speech} speech spans, ${d.sections.length} sections`);
  },
  'sound sfx': (d) => {
    print(`${d.clicks} clicks, ${d.transitions} whooshes, ${d.cards} pops${d.applied ? ` on track ${d.track}` : d.proposed ? ' proposed (add --apply)' : ''}`);
    for (const p of d.problems) print(`note: ${p}`);
  },
  'sound voice': (d) => {
    for (const l of d.lines) print(`${l.clip}\t${l.integrated} LUFS\t${l.truePeak} dBTP\tgain ${l.gainDb} dB${l.capped ? ' (held for peaks)' : ''}${l.sourceClipped ? '\tSOURCE CLIPPED' : ''}`);
    for (const w of d.warnings) print(`WARN ${w}`);
    print(d.applied ? 'applied' : 'measured only (add --apply)');
  },
  'preview-live': (d) => {
    print(`${d.url}\nplan ${d.planKey} r${String(d.revision).slice(0, 8)}  ${d.duration} s  ${d.overlays} overlays  sound ${d.audio}${d.exactAudio ? ' (exact available)' : ''}  compiled in ${d.compileMs} ms${d.pending.length ? `  ${d.pending.length} files being made` : ''}`);
    if (d.error) { print(`a newer edit did not compile (the link keeps the last good plan): ${d.error.problems?.[0] ?? ''}`); process.exitCode = 2; }
  },
  qa: (d) => print(`job ${d.id} ${d.status} (studio status ${d.id}, or --wait)`),
  status: (d) => print(d),
  renders: (d) => { for (const x of d) print(`${x.key}\t${x.format.id}\t${x.duration} s\t${x.renderedAt}\t${x.path}`); },
  frames: (d) => { for (const f of d.frames) print(`${f.at}\t${f.path}`); },
};

/** render and qa --wait: follow the job in the terminal. */
async function studioWaitJob({ method, params, options }) {
  const r = await studioCall(method, params, { json: options.json && !options.wait });
  if (!r.ok) return;
  if (!options.wait) { if (!options.json) print(`job ${r.data.id} ${r.data.status}`); return; }
  let job = r.data;
  let shown = '';
  while (['queued', 'running'].includes(job.status)) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const s = await studioCall('renderStatus', { job: job.id }, {});
    if (!s.ok) return;
    job = s.data;
    const line = `${job.phase} ${Math.round((job.fraction ?? 0) * 100)}%`;
    if (!options.json && line !== shown) { process.stderr.write(`\r${line}   `); shown = line; }
  }
  if (!options.json) process.stderr.write('\n');
  if (options.json) print(JSON.stringify(job, null, 2));
  else if (job.status === 'done' && method === 'qaRun') { print(`QA ${job.result.pass ? 'pass' : 'FAIL'}: ${job.result.summary ?? ''}`); for (const c of job.result.checks ?? []) if (c.status !== 'pass') print(`${c.status}\t${c.id}\t${c.reason ?? ''}`); if (!job.result.pass) process.exitCode = 3; }
  else if (job.status === 'done') print(`${job.result.path}${job.result.cached ? ' (cached)' : ''}\n${job.result.duration} s, ${job.result.format.width}x${job.result.format.height}${job.result.draft ? ' draft' : ''}, rendered in ${job.result.timings.totalSeconds} s`
    + `${job.result.scenesRendered !== undefined ? `\nscenes: ${job.result.scenesRendered} encoded, ${job.result.scenesReused} reused` : ''}${job.result.captions ? `\ncaptions: ${job.result.captions}` : ''}`);
  else print(`${job.status}: ${job.error?.message ?? ''}`);
  if (job.status !== 'done') process.exitCode = 2;
}

// The studio commands' terminal side (the commands themselves: server/ai/commands/cli/studio.js).
async function studioRun(spec, method, params, options, path, { input } = {}) {
  const r = await studioFollowPending(method, params, options);
  if (r.ok && !options.json) STUDIO_PRINT[path.replace(/^studio /, '')]?.(r.data, input);
  return r;
}

/** A Studio job the terminal follows to its end, printing progress; the result for `show`. */
async function studioFollowJob(method, params, options, { progress = true } = {}) {
  const r = await studioCall(method, params, {});
  if (!r.ok) return null;
  let job = r.data;
  let shown = '';
  while (['queued', 'running'].includes(job.status)) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const s = await studioCall('renderStatus', { job: job.id }, {});
    if (!s.ok) return null;
    job = s.data;
    const line = `${job.phase} ${Math.round((job.fraction ?? 0) * 100)}%${job.etaSeconds != null ? ` (about ${Math.round(job.etaSeconds)} s left)` : ''}`;
    if (progress && !options.json && line !== shown) { process.stderr.write(`\r${line}   `); shown = line; }
  }
  if (progress && !options.json) process.stderr.write('\n');
  return job;
}

Object.assign(STUDIO_PRINT, {
  why: (d) => print(d),
  'preview-share': (d) => print(`${d.lanUrl ?? d.url}\nlink ${d.id}  expires ${d.expiresAt}${d.lanUrl ? `  (in this session: ${d.url})` : ''}${d.note ? `\n${d.note}` : ''}`),
  'preview-links': (d) => {
    print(d.lan ? `LAN listener on ${d.lan.address}:${d.lan.port}` : 'LAN listener off');
    for (const l of d.links) print(`  ${l.id}  ${l.active ? 'active ' : l.revokedAt ? 'revoked' : 'expired'}  ${l.project}${l.lan ? '  lan' : ''}  expires ${l.expiresAt}${l.label ? `  ${l.label}` : ''}`);
  },
  'preview-revoke': (d, input) => print(`revoked ${input.id}${d.lan ? '' : '; LAN listener off'}`),
  'preview-lan': (d) => print(d.lan ? `LAN listener on ${d.lan.address}:${d.lan.port}` : 'LAN listener off'),
  'preview-plan': (d) => {
    if (!d.ok) { print('the document does not compile:'); for (const p of d.problems) print(`  ${p}`); process.exitCode = 2; return; }
    print(`plan ${d.planKey}  ${d.format.id} ${d.format.width}x${d.format.height}  ${d.range.from}-${d.range.to} of ${d.duration} s  mix ${d.audio.mixReady ? 'cached' : 'not cached'}`);
    print(`overlays ${d.overlays.length}, media ${d.media.length} (${d.media.filter(m => !m.proxyReady).length} proxies to make)`);
    for (const s of d.scenes) print(`  ${String(s.start).padStart(8)}  ${s.id}${s.title ? `  ${s.title}` : ''}`);
    const approx = [...new Set(d.fidelity.filter(f => f.class !== 'E').map(f => `${f.effect} (${f.class})`))];
    if (approx.length) print(`approximated: ${approx.join(', ')}`);
  },
  'cache stats': (d) => {
    const mb = n => `${(n / 2 ** 20).toFixed(1)} MiB`;
    if (d.document) for (const [kind, v] of Object.entries(d.document)) if (v?.files !== undefined) print(`${kind}\t${v.files} files\t${mb(v.bytes)}`);
    if (d.shared) print(`shared scenes\t${d.shared.scenes.files} files\t${mb(d.shared.scenes.bytes)}\t${d.shared.dir}`);
  },
  'cache clear': (d) => print(`removed ${d.files} files (${(d.bytes / 2 ** 20).toFixed(1)} MiB)`),
  'sound check': (d) => {
    print(`${d.render}: ${d.loudness.integrated} LUFS (target ${d.loudness.target}), true peak ${d.loudness.truePeak} dBTP (max ${d.loudness.truePeakTarget}), LRA ${d.loudness.range} LU`);
    print(`clipping: ${d.clipping.runs} runs, sample peak ${d.clipping.samplePeakDb} dBFS`);
    print(`clicks: ${d.clicks.other.length} outside speech and effects, ${d.clicks.music ? d.clicks.music.length : 'no'} in the music${d.clicks.inSpeech ? `; ${d.clicks.inSpeech} speech transients` : ''}${d.clicks.onEffects ? `, ${d.clicks.onEffects} on sound effects` : ''} (not faults)`);
    if (d.ducking) print(`bed: ducks ${d.ducking.depthDb} dB under speech (${d.ducking.method})`);
    if (d.plot) print(`plot: ${d.plot}`);
    for (const w of d.warnings) print(`WARN ${w}`);
    if (!d.ok) process.exitCode = 3;
  },
  'capture start': (d) => print(`recording ${d.take} (${d.encoder || 'encoder ?'}, ${d.backend || 'source ?'})`),
  'capture mark': (d) => print(`${d.kind} at ${d.videoSeconds ?? '?'} s${d.label ? `: ${d.label}` : ''}`),
  'capture status': (d) => print(d),
  'capture events': (d) => { for (const e of d.events) print(`${String(e.v ?? '?').padStart(8)}  ${e.type}${e.kind ? `/${e.kind}` : ''}  ${e.label || e.key || e.button || e.change || ''}`); },
  'capture index': (d) => { for (const t of d.takes) print(`${t.asset}\t${t.marks.join(', ') || 'no marks'}${t.outputs ? '' : '\t(no output geometry recorded)'}`); },
  camera: (d) => {
    for (const sh of d.shots) print(`${String(sh.t).padStart(6)} s  zoom ${sh.zoom} at ${sh.x},${sh.y}  ${sh.why}`);
    for (const p of d.problems) print(`note: ${p}`);
    print(d.applied ? `applied ${d.keys.length} keys` : `${d.keys.length} keys proposed (add --apply to write them)`);
  },
  cursor: (d, input) => {
    if (input.remove) { print(d.removed ? `removed the cursor of ${d.clip}` : 'no cursor to remove'); return; }
    print(`${d.clip}: ${d.mode} cursor, ${d.clicks} clicks, ${d.typing} typing bursts`);
    for (const p of d.problems) print(`note: ${p}`);
    print(d.applied ? `applied: clip ${d.asset} on track ${d.track}` : 'proposed (add --apply to add the cursor clip)');
  },
  stage: (d, input) => {
    if (input.remove) { print(d.removed ? `removed the stage of ${d.clip}` : 'no stage to remove'); return; }
    const st = d.stage;
    print(`${d.clip}: ${st.backdrop.kind} backdrop (${st.backdrop.colors ? 'own colours' : st.backdrop.palette}), device ${st.device}, motion ${st.motion}${st.keys.length ? `, ${st.keys.length} keys` : ''}`);
    for (const f of d.formats) print(`  ${f.format}: screen ${f.screen.w}x${f.screen.h} in a ${f.unit.w}x${f.unit.h} unit at ${f.unit.x},${f.unit.y}${f.moves ? ', moving' : ''}`);
    for (const p of d.problems) print(`  WARN ${p}`);
    print(d.applied ? `applied (revision ${d.revision})` : 'proposed (add --apply to write it)');
  },
  autozoom: (d) => {
    for (const sg of d.segments) print(`${String(sg.from).padStart(6)}-${sg.to} s  zoom ${sg.zoom} at ${sg.x},${sg.y}  ${sg.why}`);
    for (const p of d.problems) print(`note: ${p}`);
    print(d.applied ? `applied ${d.keys.length} keys${d.cursorRedrawn ? `, cursor ${d.cursorRedrawn} redrawn` : ''}` : `${d.keys.length} keys proposed (add --apply to write them)`);
  },
  'region list': (d) => {
    for (const k of d.kinds) print(`kind ${k.kind}${k.audio ? ' (sound)' : ''}: off${k.set.length ? `, set ${k.set.join(', ')}` : ''}`);
    if (d.legacySceneMusic) print(`older per-scene music on ${d.legacySceneMusic.join(', ')}: os-cfg studio region migrate rewrites it as regions`);
    printRegions(d);
  },
  'region add': (d) => printRegions(d),
  'region change': (d) => printRegions(d),
  'region remove': (d) => printRegions(d),
  'region migrate': (d) => { print(`${d.moved} scene music setting(s) moved to regions`); printRegions(d); },
  transition: (d) => {
    for (const [f, v] of Object.entries(d.formats ?? {})) {
      if (!v.ok) { print(`${f}: ${v.problems.join('; ')}`); process.exitCode = 2; continue; }
      const t = v.transition;
      print(t ? `${f}: ${t.plugin} ${t.from} -> ${t.to}, ${t.start}-${t.end} s (cut ${t.cut} s)${t.shortened ? `, shortened from ${t.requested} s: not enough media around the cut` : ''}` : `${f}: no transition`);
    }
  },
  ramp: (d) => {
    if (d.job) { print(d.job.id); return; }
    print(`${d.asset}: ${d.sourceDuration} s -> ${d.duration} s (saved ${d.saved} s, encoded in ${d.encodeSeconds} s)`);
    for (const g of d.ranges) print(`  ${g.rate}x  source ${g.sourceFrom}-${g.sourceTo} s -> ${g.start}-${g.end} s`);
    if (d.applied) print(`clip ${d.clip} now uses it${d.badges.length ? `; badges ${d.badges.join(', ')}` : ''}`);
  },
});

const printRegions = (data) => {
  for (const [f, v] of Object.entries(data.formats ?? {})) {
    if (!v.ok) { print(`${f}: ${v.problems.join('; ')}`); process.exitCode = 2; continue; }
    for (const r of v.regions) print(`${f}\t${r.id}\t${r.kind ?? `track ${r.track}`}\t${r.start.toFixed(2)}-${r.end.toFixed(2)} s\t${r.off ? 'off' : Object.entries(r.set ?? {}).map(([k, x]) => `${k}=${x}`).join(' ')}`);
  }
};

/** Waits for one session event on `topic` whose data passes `test` (shot-list `until.event`). Resolves false on timeout. */
function waitSessionEvent(topic, test, timeoutMs) {
  const currentUid = process.getuid?.() || 0;
  const uid = resolveUid(process.env.APPMAGE_UID || (currentUid > 0 ? String(currentUid) : '1000'));
  return new Promise((resolve, reject) => {
    let session = null, settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); try { session?.close(); } catch { /* closed */ } resolve(value); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    openTransportSession(uid, msg => {
      if (msg.type === 'event' && msg.topic === topic) { let ok = false; try { ok = test(msg.data); } catch { ok = false; } if (ok) finish(true); }
    }, () => finish(false)).then(s => { session = s; if (settled) s.close(); else s.send({ v: 1, type: 'subscribe', topic }); }, err => { settled = true; clearTimeout(timer); reject(err); });
  });
}

/** Where `studio prep` keeps what it changed, in the session user's home (so `studio restore` can put it back). */
function recordingPrepStore() {
  const currentUid = process.getuid?.() || 0;
  const uid = resolveUid(process.env.APPMAGE_UID || (currentUid > 0 ? String(currentUid) : '1000'));
  const home = execFileSync('getent', ['passwd', String(uid)], { encoding: 'utf8' }).trim().split(':')[5];
  const dir = join(home, '.local', 'state', 'appmage');
  const file = join(dir, 'studio-recording-prep.json');
  const own = async target => { if (currentUid === 0) await chownAsync(target, uid, uid).catch(() => {}); };
  return {
    file,
    readState: async () => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } },
    writeState: async state => {
      await mkdirAsync(dir, { recursive: true });
      await own(join(home, '.local', 'state')); await own(dir);
      const temp = `${file}.${process.pid}.tmp`;
      await writeFileAsync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await own(temp);
      await renameAsync(temp, file);
    },
    removeState: async () => { await rmAsync(file, { force: true }); },
  };
}

function printPrep(result, options) {
  if (options.json) { print(JSON.stringify(result, null, 2)); }
  else {
    for (const line of result.done) print(`ok    ${line}`);
    for (const p of result.problems) print(`WARN  ${p}`);
  }
  if (!result.ok) process.exitCode = 3;
}

const prepCall = (method, params) => callRpc(method, params, method === 'UiControllerRpc.runBatch' ? (params.timeout ?? 30000) + 5000 : undefined);

/** `<namespace> commands`: that namespace's part of os-cfg's own command tree. */
function namespaceCommands(category) {
  return ({ options }) => {
    const selected = flattenCommandTree(serializeCommand(program)).filter(command => command.path === category || command.path.startsWith(`${category} `));
    if (options.json) print(JSON.stringify({ schemaVersion: 1, command: 'os-cfg', category, commands: selected }, null, 2));
    else for (const command of selected) print(`${command.path}${command.description ? `\t${command.description}` : ''}`);
  };
}

const STUDIO_ACTIONS = {
  'studio render': studioWaitJob,
  'studio qa': studioWaitJob,
  'studio music': async ({ method, params, options }) => waitStudioGeneration(await studioCall(method, params, {}), options),
  'studio sfx': async ({ method, params, options }) => waitStudioGeneration(await studioCall(method, params, {}), options),
  'studio benchmark': async ({ method, params, options }) => {
    const job = await studioFollowJob(method, params, options);
    if (!job) return;
    if (job.status !== 'done') { print(`${job.status}: ${job.error?.message ?? ''}`); process.exitCode = 2; return; }
    if (options.json) { print(JSON.stringify(job.result, null, 2)); return; }
    const b = job.result;
    print(`${b.duration} s film in ${b.timings.totalSeconds} s: ${b.speed}x  encoder ${b.encoder?.name ?? '-'}${b.encoder?.device ? ` (${b.encoder.device})` : ''}  overlay workers ${b.timings.overlayWorkers ?? 0}  parts at once ${b.timings.partsAtOnce ?? 1}`);
    print(Object.entries(b.timings.phases ?? {}).map(([k, v]) => `${k} ${v}s`).join('  '));
    for (const p of b.timings.parts ?? []) print(`  part ${p.scene ?? '-'} ${p.start}-${p.end} s: ${p.seconds} s (${p.speed}x)${p.early ? ' early' : ''}`);
    print(`machine: ${b.machine?.cpu ?? '?'}, ${b.machine?.threads ?? '?'} threads, ${b.machine?.memoryGiB ?? '?'} GiB`);
  },
  'studio parity': async ({ method, params, options }) => {
    const r = await studioCall(method, params, {});
    if (!r.ok) return;
    const s = await waitStudioJob(r.data, { timeoutMs: 1800000 });
    if (!s.ok) { print(`${s.error?.code ?? 'failed'}: ${s.error?.message ?? ''}`); process.exitCode = 2; return; }
    const p = s.data;
    if (options.json) print(JSON.stringify(p, null, 2));
    else {
      print(`PARITY ${p.status.toUpperCase()}  render ${p.render}  ${p.framesCompared}/${p.frames.length} frames compared at ${p.comparedAt.width}x${p.comparedAt.height}, worst SSIM ${p.worstSsim ?? '-'}`
        + `${p.audio ? `  sound ${p.audio.offsetMs} ms apart, ${p.audio.loudnessDeltaDb} dB` : ''}`);
      for (const f of p.failures) print(`  differs: ${f}`);
      for (const f of p.expected ?? []) print(`  expected: ${f}`);
      const only = [...new Set((p.expectedDifferences ?? []).map(e => e.effect))];
      if (only.length) print(`  render-only effects (expected differences): ${only.join(', ')}`);
      for (const f of p.frames.filter(x => x.sideBySide)) print(`  look: ${f.sideBySide}`);
      for (const n of p.notes ?? []) print(`  note: ${n}`);
    }
    if (p.status !== 'pass') process.exitCode = p.status === 'fail' ? 2 : 3;
  },
  'studio preview': async ({ method, params, options }) => {
    const r = await studioCall(method, params, { quiet: true });
    if (!r.ok) return;
    const done = await waitStudioJob(r.data, { timeoutMs: 1800000 });
    if (options.json) return print(JSON.stringify(done, null, 2));
    if (!done.ok) { print(`${done.data?.status ?? 'failed'}: ${done.error?.message ?? ''}`); process.exitCode = 2; return; }
    const b = done.data;
    print(`${b.url ?? '(no preview route in this session)'}\n${b.dir}\n${b.range.from}-${b.range.to} s, ${b.overlays} overlays, sound ${b.audio}, ${b.files} files, ${Math.round(b.bytes / 1048576)} MiB`);
  },
  'studio review': async ({ method, params, options }) => {
    // A long render's first review answers "pending" while it is measured in the background: ask again, quietly.
    let r = await studioCall(method, params, {});
    for (const until = Date.now() + 15 * 60_000; r.ok && r.data?.pending && Date.now() < until;) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      r = await studioCall(method, params, {});
    }
    if (r.ok && options.json) print(JSON.stringify(r, null, 2));
    if (r.ok && r.data?.pending) { printError('review: the render is still being measured; run review again'); process.exitCode = 4; return; }
    if (!r.ok || options.json) return;
    const d = r.data, span = f => (f.at === null ? '' : `${f.at}-${f.until ?? 'end'} s  `);
    print(`${d.render}  ${d.duration} s${d.loudness ? `  ${d.loudness.integrated} LUFS` : ''}  ${d.ok ? 'no warnings' : `${d.warnings.length} warning(s)`}`);
    if (d.sheet) print(`sheet: ${d.sheet}`);
    for (const f of d.warnings) print(`WARN  ${span(f)}${f.message}`);
    for (const f of d.info) print(`info  ${span(f)}${f.message}`);
    for (const n of d.notes) print(`note  ${n}`);
    if (!d.ok) process.exitCode = 3;
  },
  'studio capture stop': async ({ method, params, options }) => {
    // The stop returns a job at once (finalizing a long take outlasts the RPC deadline); wait for its result.
    const started = await studioCall(method, params, { ...options, json: false, quiet: true });
    const r = started.ok ? await waitStudioJob(started.data, { timeoutMs: Number(options.timeout || 900) * 1000 }) : started;
    if (options.json) print(JSON.stringify(r, null, 2));
    if (!r.ok) { if (started.ok && !options.json) print(JSON.stringify(r, null, 2)); process.exitCode = 2; return; }
    if (!options.json) print(`${r.data.take.take}: ${r.data.take.events} events, ${r.data.take.marks} marks${r.data.asset ? `, asset ${r.data.asset.id} (${Math.round((r.data.asset.facts.duration || 0) * 10) / 10} s)` : ''}`);
    for (const w of r.data.take.warnings ?? []) print(`warning: ${w}`);
    // A take whose video is black is not a usable take: scripts and agents retake on this exit code.
    if (r.data.take.quality?.ok === false) process.exitCode = 3;
  },
  // --keys: the proposed (or applied) keys alone, as JSON on stdout; problems on stderr.
  'studio camera': async ({ spec, method, params, options, input }) => {
    if (!options.keys) return studioRun(spec, method, params, options, 'studio camera', { input });
    const r = await studioCall(method, params, {});
    if (!r.ok) return;
    for (const p of r.data.problems ?? []) printError(`note: ${p}`);
    print(JSON.stringify(r.data.keys));
  },
  // --background answers the job at once; without it a queued encode is followed to its result.
  'studio ramp': async ({ method, params, options, input }) => {
    const r = await (options.background ? studioCall : studioFollowPending)(method, params, options);
    if (r.ok && !options.json) STUDIO_PRINT.ramp(r.data, input);
  },
  'studio import': async ({ spec, method, params, options, input }) => {
    if (!options.background) return studioRun(spec, method, params, options, 'studio import', { input });
    const r = await studioCall(method, params, options);
    if (r.ok && !options.json) print(`job ${r.data.job.id} ${r.data.job.status}`);
  },
  'studio shoot': async ({ input, options }) => {
    const list = JSON.parse(await readFile(input.file, 'utf8'));
    const problems = validateShotList(list);
    if (problems.length) { for (const p of problems) printError(`shot list: ${p}`); process.exitCode = 2; return; }
    // A failed RPC throws into the runner (it fails the step, stops the recorder and runs teardown), never exits the
    // process the way callRpc does: that left a take recording and teardown not run (SHOWCASE-create, 2026-12-09).
    const call = shotListCaller((uid, method, params, timeout) => callDirectSessionRpc(uid, method, params, timeout),
      resolveUid(process.env.APPMAGE_UID || String(process.getuid?.() || 1000)), STUDIO_SLOW_TIMEOUT_MS);
    const result = await runShotList(list, { call, dry: Boolean(options.dry), only: options.only ? options.only.split(',') : null,
      actor: options.actor ?? 'os-cfg', replace: Boolean(options.replace), log: options.json ? () => {} : line => print(line),
      waitEvent: waitSessionEvent, fileExists: async file => (await stat(file).catch(() => null)) !== null,
      // `auth` steps read the shell's dialog states only (the host answers the prompt: just instance auth-prompt)
      authDialogs: async () => {
        const uid = resolveUid(process.env.APPMAGE_UID || String(process.getuid?.() || 1000));
        return listDialogs(uid, authPromptDeps({ isDev: async () => true, uidOf: () => uid }));
      } });
    if (options.json) print(JSON.stringify(result, null, 2));
    else for (const t of result.takes) print(`${t.ok ? 'ok  ' : 'FAIL'} ${t.id}${t.asset ? `  ${t.asset} ${Math.round((t.duration ?? 0) * 10) / 10} s` : ''}${t.attempts > 1 ? `  (${t.attempts} attempts)` : ''}${t.error ? `  ${t.error}` : ''}`);
    if (!result.ok) process.exitCode = 3;
  },
  'studio prep': async ({ options }) => {
    let assistant = false;
    if (options.assistant !== false) {
      const m = /^(\d+)x(\d+)$/.exec(typeof options.assistant === 'string' ? options.assistant : '1100x760');
      if (!m) throw new Error('--assistant takes WIDTHxHEIGHT, e.g. 1100x760');
      assistant = { width: Number(m[1]), height: Number(m[2]), align: options.align ?? 'center', ...(options.margin ? { margin: Number(options.margin) } : {}) };
    }
    printPrep(await prepareRecording({ assistant, dnd: options.dnd !== false, cleanChats: Boolean(options.cleanChats) }, { call: prepCall, ...recordingPrepStore() }), options);
  },
  'studio restore': async ({ options }) => printPrep(await restoreRecording({ call: prepCall, ...recordingPrepStore() }), options),
  'studio commands': namespaceCommands('studio'),
};


// ─── Typed Automation Catalog ────────────────────────────────────────────────
// ─── Creator capability and release-readiness discovery ────────────────────
// create (cli/create.js): the creator contracts print CreatorRpc's envelope; the rest print as any call.
async function creatorCall(method, params, options = {}) {
  const envelope = await callRpc(`CreatorRpc.${method}`, params);
  if (options.json || !envelope.ok) print(JSON.stringify(envelope, null, 2));
  else printData(envelope.data, options);
  if (!envelope.ok) process.exitCode = 2;
  return envelope;
}

// Everyday recording and background (2026-12-04): the same RPCs the Screenshot app and the
// desktop use, as plain commands, so "record my voice" or "change my wallpaper" is one command.
// record and wallpaper (cli/record.js, cli/wallpaper.js): how their results read in a terminal.
const RECORD_WALLPAPER_PRINT = {
  'record start': (res, input) => (!res?.success ? print(JSON.stringify(res, null, 2))
    : print(`Recording ${input.voice ? 'your voice' : 'the screen'} to ${res.filepath} (stop with: os-cfg record stop)`)),
  'record stop': (res) => (!res?.success ? print(JSON.stringify(res, null, 2))
    : print(`Saved ${res.filepath} (${Math.round((res.durationMs || 0) / 1000)} s, ${Math.round((res.bytes || 0) / 1024)} KB)`)),
  'wallpaper change': (res) => {
    if (!res?.changed) return print(`Not changed: ${res?.reason || 'unknown'}`);
    const look = res.chosen ? ` -- ${res.looks.join(', ')}, luminance ${Math.round(res.chosen.luminance * 100)}%, colourfulness ${res.chosen.colourfulness}` : '';
    print(`Changed the background (${res.picture})${look}${res.note ? ` (${res.note})` : ''}`);
  },
};













// Workflows -- saved OS-command steps that run unattended. The same WorkflowRpc
// methods back the Assistant's `os workflow ...` commands.
async function workflowInput(ref) {
  // A file of JSON (or - for stdin); anything else is a saved workflow's id.
  if (ref === '-') return { workflow: JSON.parse(readFileSync(0, 'utf8')) };
  if (ref && (ref.endsWith('.json') || ref.includes('/')) && existsSync(ref)) return { workflow: JSON.parse(await readFile(ref, 'utf8')) };
  return { id: ref };
}
const jsonOption = (value, name) => {
  if (value === undefined) return undefined;
  const text = existsSync(value) ? readFileSync(value, 'utf8') : value;
  try { return JSON.parse(text); } catch { throw Object.assign(new Error(`${name} must be JSON or a JSON file`), { code: 'INVALID_ARGS' }); }
};
const workflowResult = (result, options) => {
  printData(result, options);
  if (result && result.ok === false) process.exitCode = 1;
};
// workflow and thread (cli/workflow.js): os-cfg's actions read workflow JSON and --event/--context/--data
// from a file (- for stdin) too.

// ─── Every command defined once for os-cfg and the os tool (server/ai/commands/cli/) ───
// Only how a result reads in a terminal lives in this file: CLI_PRINT[path](data, input) for a plain
// call, CLI_ACTIONS[path] for a terminal behaviour of its own (a wait on a job, a cli-only tool).
// automate plan --output: the plan is also saved, for a later exact `automate run <file>`.
const AUTOMATE_ACTIONS = {
  'automate plan': async ({ spec, options, input }) => {
    const params = await spec.params(input, { path: (p) => absolutePath(p, { cwd: process.cwd() }) });
    const envelope = await callRpc('AutomationRpc.plan', params);
    printShared('automate plan', envelope, options, input);
    if (options.output && envelope?.ok) await writeFileAsync(options.output, `${JSON.stringify(envelope.data, null, 2)}\n`, { mode: 0o600 });
  },
};
// The local administration groups (cli/local-admin.js): cli-only, so their actions live here.
// positional(fn): the action as commander would call it, fn(...arguments, options).
const positional = (fn) => ({ args, options }) => fn(...args, options);
const LOCAL_ADMIN_ACTIONS = {
  'autologin status': positional(async () => {
    try {
      const state = getAutologinStatusLocal();
      print(`\n\x1b[1mAutologin Status:\x1b[0m`);
      print(`  Enabled:   ${state.enabled ? "\x1b[32mYES\x1b[0m" : "\x1b[31mNO\x1b[0m"}`);
      print(`  User:      \x1b[36m${state.user}\x1b[0m`);
      print(`  Command:   ${state.command}\n`);
    } catch (err) {
      printError(`\x1b[31mError: ${err.message}\x1b[0m`);
      process.exit(1);
    }
  }),
  'autologin enable': positional(async (username) => {
    try {
      if (process.getuid?.() !== 0) {
        printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
        process.exit(1);
      }
      enableAutologinLocal(username);
      print(`\x1b[32mSuccessfully enabled autologin for user '${username}'.\x1b[0m`);
    } catch (err) {
      printError(`\x1b[31mError: ${err.message}\x1b[0m`);
      process.exit(1);
    }
  }),
  'autologin disable': positional(async () => {
    try {
      if (process.getuid?.() !== 0) {
        printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
        process.exit(1);
      }
      disableAutologinLocal();
      print(`\x1b[32mSuccessfully disabled autologin.\x1b[0m`);
    } catch (err) {
      printError(`\x1b[31mError: ${err.message}\x1b[0m`);
      process.exit(1);
    }
  }),
  'user list': positional(() => {
    if (process.getuid?.() !== 0) {
      printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
      process.exit(1);
    }
    const passwd = execFileSync("getent", ["passwd"], { encoding: "utf8" });
    const users = passwd.split("\n").filter(Boolean).map(line => {
      const [username, , uid, gid, gecos, home, shell] = line.split(":");
      return { username, uid: Number(uid), home, shell };
    }).filter(u => u.uid >= 1000 && u.uid < 65534); // uid range: accounts of the installed system

    const isAdmin = (username) => {
      if (username === "root") return true;
      const groups = execFileSync("id", ["-nG", username], { encoding: "utf8" }).trim().split(/\s+/);
      return groups.some(group => ["wheel", "sudo", "admin"].includes(group));
    };

    print(`\n\x1b[1mSystem Users:\x1b[0m`);
    users.forEach(u => {
      const adminStr = isAdmin(u.username) ? "\x1b[32mAdmin\x1b[0m" : "\x1b[30mStandard\x1b[0m";
      print(`  - \x1b[36m${u.username.padEnd(16)}\x1b[0m (UID: ${u.uid}) [${adminStr}]`);
    });
    print("");
  }),
  'user create': positional((username, options) => {
    if (process.getuid?.() !== 0) {
      printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
      process.exit(1);
    }
    // The password comes on stdin (never argv). Every new home is a subvolume home sharing the
    // drive, with no size (disk-encryption-and-home-storage.md §5.5).
    const password = readFileSync(0, 'utf8').replace(/[\r\n]+$/, '');
    if (!password) throw new Error('A non-empty password is required on standard input.');
    const payload = { password, shell: '/bin/bash', isAdmin: Boolean(options.admin), storage: 'subvolume' };
    try {
      runHomedUserctl('create', username, payload);
      print(`\x1b[32mSuccessfully created user '${username}'${options.admin ? " as Administrator" : ""}.\x1b[0m`);
    } catch (err) {
      printError(`\x1b[31mError creating user: ${err.message}\x1b[0m`);
      process.exitCode = 1;
    }
  }),
  'user delete': positional((username, options) => {
    if (options.erase === true && refuseForAssistant()) return;
    if (process.getuid?.() !== 0) {
      printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
      process.exit(1);
    }
    if (username === "appmage" || username === "root") {
      printError(`\x1b[31mError: Protected system account '${username}' cannot be deleted.\x1b[0m`);
      process.exit(1);
    }
    try {
      // appmage-userctl waits (about 60 s) while homed is still closing a just-signed-out home.
      const answer = JSON.parse(runHomedUserctl('remove', username, { erase: options.erase === true }, { quiet: true }));
      print(`\x1b[32mSuccessfully deleted user '${username}'.\x1b[0m ${removedDataText(answer.data)}`);
    } catch (err) {
      printError(`\x1b[31mError deleting user: ${userctlErrorText(err)}\x1b[0m`);
      process.exitCode = 1;
    }
  }),
  'user kept': positional((options) => {
    try {
      const { accounts } = callRoot1('RemovedAccountsList');
      if (options.json) return print(JSON.stringify(accounts, null, 2));
      if (!accounts.length) return print("No data is kept from deleted accounts.");
      accounts.forEach(entry => print([entry.target, entry.username || "(unknown)", new Date(entry.createdAt).toISOString(),
        entry.failed ? "not erased: it failed; try again with user erase-kept" : entry.erasing ? "being erased" : entry.bytes === null ? "size not measured yet" : `${entry.bytes} bytes`].join("\t")));
    } catch (err) {
      printError(`\x1b[31mError: ${userctlErrorText(err)}\x1b[0m`);
      process.exitCode = 1;
    }
  }),
  'user erase-kept': positional((id) => {
    if (refuseForAssistant()) return;
    try {
      print(removedDataText(callRoot1('RemovedAccountErase', 's', id).data));
    } catch (err) {
      printError(`\x1b[31mError: ${userctlErrorText(err)}\x1b[0m`);
      process.exitCode = 1;
    }
  }),
  'user privilege': positional((username, options) => {
    if (process.getuid?.() !== 0) {
      printError("\x1b[31mError: This command requires administrator privileges. Please run with 'sudo os-cfg'.\x1b[0m");
      process.exit(1);
    }
    if (username === "appmage" || username === "root") {
      printError(`\x1b[31mError: Protected system account '${username}' privileges cannot be modified.\x1b[0m`);
      process.exit(1);
    }
    try {
      runHomedUserctl('privilege', username, { isAdmin: Boolean(options.admin) }, { quiet: true });
      print(`\x1b[32mSuccessfully updated administrator privileges for '${username}'.\x1b[0m`);
    } catch (err) {
      printError(`\x1b[31mError updating user privileges: ${userctlErrorText(err)}\x1b[0m`);
      process.exitCode = 1;
    }
  }),
  'user migrate-to-homed': positional((username, options) => {
    if (process.getuid?.() !== 0) throw new Error("This command requires sudo.");
    const password = readFileSync(0, 'utf8').replace(/[\r\n]+$/, '');
    if (!password) throw new Error('A non-empty password is required on standard input.');
    execFileSync('/usr/lib/appmage/migrate-classic-user-to-homed', [username], {
      input: JSON.stringify({ password }),
      stdio: ['pipe', 'inherit', 'inherit']
    });
    print(`Migrated '${username}' to systemd-homed.`);
  }),
  'mem snapshot': positional(async (opts) => {
    const procs = takeMemSnapshot();
    if (opts.json) {
      print(JSON.stringify(procs, null, 2));
    } else {
      printMemSnapshot(procs, opts);
    }
  }),
  'mem watch': positional(async (opts) => {
    const interval = Math.max(500, Number(opts.interval));
    process.on('SIGINT', () => { process.stdout.write('\x1b[?25h'); process.exit(0); });
    process.stdout.write('\x1b[?25l'); // hide cursor

    const refresh = () => {
      process.stdout.write('\x1b[H\x1b[2J'); // clear screen
      const procs = takeMemSnapshot();
      printMemSnapshot(procs, opts);
      print(`\x1b[2m  Refreshing every ${interval}ms — Ctrl+C to stop\x1b[0m`);
    };

    refresh();
    setInterval(refresh, interval);
    await new Promise(() => {}); // run forever
  }),
  'mem diff': positional(async (baselineFile) => {
    const c = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m', rst: '\x1b[0m', bold: '\x1b[1m' };
    let baseline;
    try {
      baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
    } catch (err) {
      printError(`\x1b[31mCannot read baseline: ${err.message}\x1b[0m`);
      process.exit(1);
    }

    const current = takeMemSnapshot();

    // Group by label for comparison (PIDs may differ across snapshots)
    const baseMap = {};
    for (const p of baseline) baseMap[p.label] = (baseMap[p.label] || 0) + p.pss;

    const curMap = {};
    for (const p of current) curMap[p.label] = (curMap[p.label] || 0) + p.pss;

    const allLabels = new Set([...Object.keys(baseMap), ...Object.keys(curMap)]);
    const diffs = [];
    for (const label of allLabels) {
      const before = baseMap[label] || 0;
      const after = curMap[label] || 0;
      const delta = after - before;
      if (Math.abs(delta) > 512) diffs.push({ label, before, after, delta });
    }
    diffs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

    const baseTotal = baseline.reduce((s, p) => s + p.pss, 0);
    const curTotal = current.reduce((s, p) => s + p.pss, 0);
    const totalDelta = curTotal - baseTotal;

    print(`\n${c.bold}AppMageOS Memory Diff (baseline vs now)${c.rst}`);
    print(`${'─'.repeat(70)}`);
    print(`  ${'Component'.padEnd(44)} ${'Before'.padStart(12)} ${'After'.padStart(12)} ${'Delta'.padStart(12)}`);
    print(`${'─'.repeat(70)}`);

    for (const d of diffs) {
      const sign = d.delta > 0 ? '+' : '';
      const col = d.delta > 4096 ? c.r : d.delta < -4096 ? c.g : c.y;
      print(`  ${d.label.slice(0, 43).padEnd(44)} ${fmtKiB(d.before).padStart(12)} ${fmtKiB(d.after).padStart(12)} ${col}${sign}${fmtKiB(Math.abs(d.delta))}${c.rst}`);
    }

    print(`${'─'.repeat(70)}`);
    const tc = totalDelta > 0 ? c.r : c.g;
    const sign = totalDelta > 0 ? '+' : '-';
    print(`  ${'TOTAL'.padEnd(44)} ${fmtKiB(baseTotal).padStart(12)} ${fmtKiB(curTotal).padStart(12)} ${tc}${sign}${fmtKiB(Math.abs(totalDelta))}${c.rst}`);

    if (totalDelta > 50 * 1024) {
      print(`\n${c.r}  ⚠ Memory grew by ${fmtKiB(totalDelta)} — check for WebKit renderer leaks.${c.rst}`);
      print(`${c.d}  Hint: each unclosed WebView keeps its renderer process alive.${c.rst}`);
    } else if (totalDelta < -50 * 1024) {
      print(`\n${c.g}  ✓ Memory freed ${fmtKiB(Math.abs(totalDelta))} since baseline.${c.rst}`);
    }
    print('');
  }),
  'subsystem list': positional((options) => {
    const output = execFileSync('/usr/lib/appmage/appmage-subsystemctl', ['list'], { encoding: 'utf8' });
    printData(JSON.parse(output), options);
  }),
  'subsystem status': positional((id, options) => {
    const output = execFileSync('/usr/lib/appmage/appmage-subsystemctl', ['status', id], { encoding: 'utf8' });
    printData(JSON.parse(output), options);
  }),
  'subsystem enable': positional((id, options) => {
    if (process.getuid?.() !== 0) throw new Error(`os-cfg subsystem enable requires sudo.`);
    const output = execFileSync('/usr/lib/appmage/appmage-subsystemctl', ['enable', id], { encoding: 'utf8' });
    printData(JSON.parse(output), options);
  }),
  'subsystem disable': positional((id, options) => {
    if (process.getuid?.() !== 0) throw new Error(`os-cfg subsystem disable requires sudo.`);
    const output = execFileSync('/usr/lib/appmage/appmage-subsystemctl', ['disable', id], { encoding: 'utf8' });
    printData(JSON.parse(output), options);
  }),
  'reload': positional(async (target) => {
    if (!["desktop", "login", "lock", "all"].includes(target)) {
      printError(`\x1b[31mError: Invalid reload target '${target}'. Choose from: desktop, login, lock, all.\\x1b[0m`);
      process.exit(1);
    }
    try {
      print(`Sending reload request for target: ${target}...`);
      await callRpc("SystemRpc.reloadTarget", { target });
      print(`\x1b[32mSuccessfully sent reload signal for target '${target}'.\x1b[0m`);
    } catch (err) {
      printError(`\x1b[31mError: ${err.message}\x1b[0m`);
      process.exit(1);
    }
  }),
};
// ui and rpc (cli/ui.js, cli/rpc.js): os-cfg's own actions, on a session's transport socket (--uid).
const UI_RPC_ACTIONS = {
  'ui surfaces': positional(async options => {
    const result = await callDirectSessionRpc(resolveUid(options.uid), 'UiControllerRpc.surfaces', options.compact ? { detail: 'compact' } : {});
    print(JSON.stringify(result, null, 2));
  }),
  'ui resolve': positional(async options => {
    // --target '{"app":…,"control":…}' (the Assistant's form) fills the flags it doesn't give.
    const t = options.target ? JSON.parse(options.target) : {};
    options = { ...options, appId: options.appId ?? t.app ?? t.appId, surface: options.surface ?? t.surface, window: options.window ?? t.window ?? t.windowInstanceId,
      view: options.view ?? t.view, control: options.control ?? t.control ?? t.controlId, command: options.command ?? t.command ?? t.commandId };
    const query = { appId: options.appId, surface: options.surface, windowInstanceId: options.window, view: options.view, controlId: options.control, commandId: options.command,
      detail: options.full ? "full" : options.includeMenus ? "menus" : "compact" };
    for (const key of Object.keys(query)) if (query[key] === undefined) delete query[key];
    const result = await callDirectSessionRpc(resolveUid(options.uid), 'UiControllerRpc.resolveTarget', query);
    print(JSON.stringify(result, null, 2));
  }),
  'ui act': positional(async (targetJson, kind, id, options) => {
    const target = exactUiTarget(JSON.parse(targetJson));
    const operation = { kind, id };
    if (options.operation) operation.operation = options.operation;
    if (options.value !== undefined) operation.value = JSON.parse(options.value);
    const result = await callDirectSessionRpc(resolveUid(options.uid), 'UiControllerRpc.executeSemantic', { target, operation, timeout: Number(options.timeout) }, Number(options.timeout) + 5000);
    print(JSON.stringify(result, null, 2));
    const verification = result.results?.[0]?.value?.verification;
    if (!result.ok || (verification?.supported && !verification.passed)) process.exitCode = 1;
  }),
  'ui wait-ready': positional(async (surface, options) => {
    const match = await waitForUiReady(surface, {
      timeout: Number(options.timeout),
      fetchSurfaces: remaining => callDirectSessionRpc(resolveUid(options.uid), 'UiControllerRpc.surfaces', { detail: 'compact' }, remaining)
    });
    print(JSON.stringify(match, null, 2));
  }),
  'ui batch': positional(async (file, options) => {
    const requested = existsSync(file) ? file : join('/usr/share/appmage/ui-controller/batches', file.endsWith('.json') ? file : `${file}.json`);
    if (!existsSync(requested)) throw new Error(`UI Controller batch not found: ${file}`);
    const document = JSON.parse(readFileSync(requested, 'utf8'));
    const steps = Array.isArray(document) ? document : document.steps;
    if (!Array.isArray(steps) || steps.length === 0) throw new Error('UI batch must contain a non-empty steps array.');
    const result = await callDirectSessionRpc(
      resolveUid(options.uid),
      'UiControllerRpc.runBatch',
      { surface: options.surface, steps, timeout: Number(options.timeout) },
      Number(options.timeout) + 5000
    );
    print(JSON.stringify(result, null, 2));
    // A step-level failure no longer throws away the batch's results
    // (see UiController.js/UiControllerService.js) -- they're always
    // printed above. The exit code is what scripts/CI actually check,
    // so it must still reflect success/failure for automation to be
    // able to tell without re-parsing the JSON itself.
    if (!result.ok) process.exitCode = 1;
  }),
  'ui eval': positional(async (codeOrFile, options) => {
    // A file argument is deliberately preferred over an inline string --
    // JS containing quotes/newlines/backslashes has to survive THIS
    // shell, just(1)'s own recipe quoting, and qga-client.py's own
    // command wrapping intact to reach the guest at all (confirmed live,
    // repeatedly, this session: multi-layer shell escaping for anything
    // non-trivial is genuinely unreliable). Write the code to a file and
    // pass that instead of fighting quoting through three shell layers.
    const code = existsSync(codeOrFile) ? readFileSync(codeOrFile, 'utf8') : codeOrFile;
    const timeout = Number(options.timeout);
    const result = await callDirectSessionRpc(
      resolveUid(options.uid),
      'UiControllerRpc.runBatch',
      { surface: options.surface, steps: [{ action: 'eval', code }], timeout },
      timeout + 5000
    );
    const step = result.results?.[0];
    if (step && !step.ok) {
      printError(step.error);
      process.exitCode = 1;
    } else {
      print(JSON.stringify(step?.value ?? result, null, 2));
      // A run that failed before its step ran (no surface, a timeout) has no step result: it
      // still fails, so scripts see a nonzero exit code, not a printed {"ok": false} and 0.
      if (!step && !result?.ok) process.exitCode = 1;
    }
  }),
  'ui login': positional(async options => {
    let password;
    if (options.passwordStdin || !process.stdin.isTTY) {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
    } else {
      password = await readSecureCredential(`Password for ${options.user}: `);
    }
    const sessions = async () => {
      const ids = execFileSync('loginctl', ['list-sessions', '--no-legend'], { encoding: 'utf8' })
        .split('\n').map(line => line.trim().split(/\s+/u)[0]).filter(Boolean);
      if (!ids.length) return [];
      const text = ids.map(id => {
        try { return execFileSync('loginctl', ['show-session', id, '-p', 'Id', '-p', 'Name', '-p', 'Class', '-p', 'Type', '-p', 'State', '-p', 'Seat'], { encoding: 'utf8' }); }
        catch { return ''; } // closed between list and show
      }).join('\n\n');
      return parseShowSession(text);
    };
    try {
      const result = await uiLogin({ user: options.user, password, timeoutMs: Number(options.timeout), switchUser: Boolean(options.switch) }, {
        sessions,
        uidOf: name => resolveUid(name),
        rpc: (uid, method, params, timeout) => callDirectSessionRpc(uid, method, params, timeout),
        waitReady: (uid, surface, timeout) => waitForUiReady(surface, {
          timeout,
          fetchSurfaces: remaining => callDirectSessionRpc(uid, 'UiControllerRpc.surfaces', { detail: 'compact' }, remaining)
        })
      });
      print(JSON.stringify(result, null, 2));
    } catch (error) {
      printError(`ui login failed: ${error.code ? `${error.code}: ` : ''}${String(error.message || error).split(password || '\u0000').join('***')}`);
      process.exitCode = 1;
    } finally {
      password = null;
    }
  }),
  'ui auth-prompt': positional(async options => {
    const deps = authPromptDeps({ isDev: isDevImage, uidOf: name => resolveUid(name) });
    if (options.list) {
      print(JSON.stringify(await listDialogs(resolveUid(options.user), deps), null, 2));
      return;
    }
    let secret = '';
    if (options.passwordStdin || !process.stdin.isTTY) {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      secret = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
    }
    try {
      const wait = Number(options.wait);
      if (!(wait >= 0 && wait <= 3600)) throw new AuthPromptError('BAD_WAIT', '--wait is seconds, 0..3600');
      const result = await authPrompt({ user: options.user, secret, waitMs: wait * 1000, expect: options.expect ?? '' }, deps);
      print(JSON.stringify(result, null, 2));
      if (result.result !== 'authorized') process.exitCode = 1;
    } catch (error) {
      printError(`ui auth-prompt: ${error.code ? `${error.code}: ` : ''}${scrubSecret(error.message || error, secret)}`);
      process.exitCode = error.exitCode ?? 1;
    } finally {
      secret = '';
    }
  }),
  'rpc call': positional(async (method, paramsArg, options) => {
    const uid = resolveUid(options.uid);
    let params = {};
    if (options.paramsStdin) {
      if (options.passwordStdin) { printError('\x1b[31m--params-stdin and --password-stdin both read stdin\x1b[0m'); process.exit(1); }
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      try { params = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { printError(`\x1b[31mInvalid JSON params on stdin\x1b[0m`); process.exit(1); }
    } else if (paramsArg || options.paramsBase64) {
      try {
        const encoded = options.paramsBase64;
        if (encoded && !/^[A-Za-z0-9+/=_-]{1,32768}$/.test(encoded)) throw new Error('invalid base64');
        params = JSON.parse(encoded ? Buffer.from(encoded, encoded.includes('+') || encoded.includes('/') || encoded.includes('=') ? 'base64' : 'base64url').toString('utf8') : paramsArg);
      }
      catch { printError(`\x1b[31mInvalid JSON params\x1b[0m`); process.exit(1); }
    }

    const timeout = Number(options.timeout);
    let context;
    try { context = JSON.parse(options.context || '{}'); }
    catch { printError(`\x1b[31mInvalid JSON context\x1b[0m`); process.exit(1); }
    if (!context || Array.isArray(context) || typeof context !== 'object') {
      printError(`\x1b[31mRPC context must be a JSON object\x1b[0m`); process.exit(1);
    }
    if (options.elevationToken) context.elevationToken = options.elevationToken;
    let session;
    const pending = new Map();
    let idCounter = 1;

    try {
      session = await openTransportSession(uid, (msg) => {
        if (msg.type === "result" || msg.type === "error") {
          const cb = pending.get(msg.id);
          if (cb) { pending.delete(msg.id); cb(msg); }
        }
      }, () => {}, { appId: options.appId });

      const invoke = (requestMethod, requestParams, requestContext = {}) => new Promise((resolve, reject) => {
        const id = idCounter++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(timedOut(timeout, requestMethod));
        }, timeout);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          if (msg.type === "error") reject(rpcErrorFromFrame(msg.error));
          else resolve(msg.result);
        });
        session.send({ v: 1, type: "request", id, method: requestMethod, params: requestParams, context: withActor(requestContext) });
      });
      if (options.elevate) {
        if (!options.passwordStdin) throw new Error('--elevate requires --password-stdin');
        const scopes = options.elevate.split(',').map(value => value.trim()).filter(Boolean);
        if (!scopes.length || scopes.some(scope => !/^[a-z][a-z0-9.-]{0,79}$/.test(scope))) throw new Error('Invalid elevation scope');
        const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
        const grant = await invoke('OSElevationRpc.requestElevation', { appId: options.appId, scopes, reason: options.elevationReason, password });
        if (!grant?.granted || !grant.elevationToken) throw new Error(grant?.reason || 'Elevation was not granted');
        context.elevationToken = grant.elevationToken;
      }
      const result = await invoke(method, params, context);

      print(JSON.stringify(result, null, 2));
    } catch (err) {
      printError(`\x1b[31mError: ${rpcErrorText(err)}\x1b[0m`);
      process.exit(1);
    } finally {
      session?.close();
      // Give Bun time to flush before exit
      await new Promise(r => setTimeout(r, 100));
    }
  }),
  'rpc events': positional(async (options) => {
    const uid = resolveUid(options.uid);
    let session;
    process.on("SIGINT", () => { session?.close(); process.exit(0); });

    const color = { event: "\x1b[36m", result: "\x1b[32m", error: "\x1b[31m", dim: "\x1b[2m", reset: "\x1b[0m" };

    try {
      session = await openTransportSession(uid, (msg) => {
        if (msg.type === "event") {
          if (options.filter && !msg.topic?.startsWith(options.filter)) return;
          const ts = new Date().toISOString().slice(11, 23);
          print(`${color.dim}[${ts}]${color.reset} ${color.event}EVENT${color.reset} ${color.dim}${msg.topic}#${msg.sequence ?? 0}${color.reset}`);
          print(JSON.stringify(msg.data, null, 2));
        } else if (msg.type === "result") {
          print(`${color.result}OK${color.reset} id=${msg.id}:`, JSON.stringify(msg.result));
        } else if (msg.type === "error") {
          print(`${color.error}ERR${color.reset} id=${msg.id}:`, msg.error?.message);
        }
      }, () => { print("\n\x1b[33mSession closed.\x1b[0m"); process.exit(0); });

      if (options.subscribe) {
        session.send({ v: 1, type: "subscribe", topic: options.subscribe });
        print(`\x1b[2mSubscribed to '${options.subscribe}'\x1b[0m`);
      }
      print(`\x1b[2mConnected to session UID ${uid}. Streaming events... (Ctrl+C to stop)\x1b[0m`);

    } catch (err) {
      printError(`\x1b[31mError: ${err.message}\x1b[0m`);
      process.exit(1);
    }
  }),
  'rpc shell': positional(async (options) => {
    const uid = resolveUid(options.uid);
    const pending = new Map();
    let idCounter = 1;
    const color = { prompt: "\x1b[1;36m", event: "\x1b[35m", result: "\x1b[32m", error: "\x1b[31m", dim: "\x1b[2m", reset: "\x1b[0m" };
    let session;

    function printHelp() {
      print(`
${color.prompt}os-cfg rpc shell — AppMageOS Interactive RPC Debugger${color.reset}
${color.dim}Connected to session UID ${uid} via /run/appmage/sessions/${uid}/transport.sock${color.reset}

Commands:
  ${color.result}Method.name${color.reset} [json-params]   Call an RPC (e.g. WallpaperRpc.getWallpapers)
  ${color.result}Method.name${color.reset} {"key":"value"}  Call with params JSON object
  ${color.event}sub <topic>${color.reset}                  Subscribe to an event topic
  ${color.event}unsub <topic>${color.reset}                Unsubscribe from an event topic
  ${color.dim}help${color.reset}                          Show this help
  ${color.dim}exit / quit / Ctrl+C${color.reset}          Exit the shell
`);
    }

    try {
      session = await openTransportSession(uid, (msg) => {
        if (msg.type === "event") {
          const ts = new Date().toISOString().slice(11, 23);
          process.stdout.write(`\r\x1b[K`);
          print(`${color.dim}[${ts}]${color.reset} ${color.event}EVT${color.reset} ${color.dim}${msg.topic}#${msg.sequence ?? 0}${color.reset} ${JSON.stringify(msg.data)}`);
          rl.prompt(true);
        } else if (msg.type === "result") {
          const cb = pending.get(msg.id);
          if (cb) { pending.delete(msg.id); cb(null, msg.result); }
        } else if (msg.type === "error") {
          const cb = pending.get(msg.id);
          if (cb) { pending.delete(msg.id); cb(new Error(msg.error?.message || "RPC error")); }
        }
      }, () => {
        print("\n\x1b[33mSession connection closed.\x1b[0m");
        rl.close();
        process.exit(0);
      });
    } catch (err) {
      printError(`\x1b[31mFailed to connect: ${err.message}\x1b[0m`);
      process.exit(1);
    }

    printHelp();

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `${color.prompt}rpc[${uid}]>${color.reset} `,
      terminal: true
    });
    rl.prompt();

    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) { rl.prompt(); return; }
      if (trimmed === "exit" || trimmed === "quit") { session.close(); rl.close(); process.exit(0); }
      if (trimmed === "help") { printHelp(); rl.prompt(); return; }

      if (trimmed.startsWith("sub ")) {
        const topic = trimmed.slice(4).trim();
        session.send({ v: 1, type: "subscribe", topic });
        print(`${color.dim}Subscribed to '${topic}'${color.reset}`);
        rl.prompt();
        return;
      }
      if (trimmed.startsWith("unsub ")) {
        const topic = trimmed.slice(6).trim();
        session.send({ v: 1, type: "unsubscribe", topic });
        print(`${color.dim}Unsubscribed from '${topic}'${color.reset}`);
        rl.prompt();
        return;
      }

      // Parse: "Method.name" or "Method.name {...params...}"
      const spaceIdx = trimmed.indexOf(" ");
      const method = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const paramStr = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      if (!/^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/.test(method)) {
        printError(`${color.error}Unknown command. Type 'help' for usage.${color.reset}`);
        rl.prompt();
        return;
      }

      let params = {};
      if (paramStr) {
        try { params = JSON.parse(paramStr); }
        catch { printError(`${color.error}Invalid JSON params: ${paramStr}${color.reset}`); rl.prompt(); return; }
      }

      const id = idCounter++;
      const started = Date.now();
      pending.set(id, (err, result) => {
        const elapsed = Date.now() - started;
        if (err) {
          printError(`${color.error}✗ ${method} (${elapsed}ms): ${err.message}${color.reset}`);
        } else {
          print(`${color.result}✓ ${method}${color.reset} ${color.dim}(${elapsed}ms)${color.reset}`);
          print(JSON.stringify(result, null, 2));
        }
        rl.prompt();
      });

      // 30s timeout per call
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          printError(`${color.error}✗ ${method}: timed out after 30s${color.reset}`);
          rl.prompt();
        }
      }, 30_000);

      session.send({ v: 1, type: "request", id, method, params, ...(ACTOR_CONTEXT ? { context: withActor() } : {}) });
    });

    rl.on("close", () => { session?.close(); process.exit(0); });
    process.on("SIGINT", () => { rl.close(); });
  }),
  'rpc transpile': positional(async (paths, options) => {
    const { transformSync } = await import('@babel/core');
    const { readFileSync, writeFileSync, readdirSync, statSync } = await import('fs');

    const APPS_DIR = '/usr/share/appmage/web-runtime/apps';
    const babelConfig = {
      plugins: [
        [
          "@babel/plugin-proposal-decorators",
          {
            legacy: true
          }
        ],
        "@babel/plugin-transform-runtime"
      ]
    };

    // Collect files to transpile
    let targets = [];
    if (options.all) {
      const rpcDirs = [
        `${APPS_DIR}/core/src/server/rpc`,
      ];
      for (const dir of rpcDirs) {
        try {
          for (const f of readdirSync(dir)) {
            if (f.endsWith('.js') && !f.endsWith('.transpiled.mjs')) targets.push(`${dir}/${f}`);
          }
        } catch { /* dir missing */ }
      }
    } else if (paths.length > 0) {
      targets = paths.map(p => (p.startsWith('/') ? p : `${process.cwd()}/${p}`));
    } else {
      printError('\x1b[31mProvide file paths or use --all\x1b[0m');
      process.exit(1);
    }

    let ok = 0, fail = 0;
    for (const filePath of targets) {
      const outPath = `${filePath}.transpiled.mjs`;
      try {
        const code = readFileSync(filePath, 'utf-8');
        const result = transformSync(code, {
          filename: filePath,
          sourceType: 'module',
          ...babelConfig,
        });
        writeFileSync(outPath, result.code, 'utf-8');
        print(`\x1b[32m✓\x1b[0m ${filePath.split('/').pop()} → .transpiled.mjs`);
        ok++;
      } catch (err) {
        printError(`\x1b[31m✗\x1b[0m ${filePath.split('/').pop()}: ${err.message}`);
        fail++;
      }
    }

    print(`\nTranspiled \x1b[32m${ok}\x1b[0m file(s)${fail ? `, \x1b[31m${fail} failed\x1b[0m` : ''}.`);

    if (options.reload) {
      print('\nReloading session services...');
      try {
        execFileSync('systemctl', ['restart', 'user-session-server@1000'], { stdio: 'inherit' });
        print('\x1b[32mSession restarted.\x1b[0m');
      } catch (err) {
        printError('\x1b[31mFailed to restart session:\x1b[0m', err.message);
      }
    }
  }),
  // ui targets: the Assistant's live_list (os_discover), read from a session's controller.
  'ui targets': positional(async (options) => {
    const targets = await callDirectSessionRpc(resolveUid(options.uid), 'UiControllerRpc.surfaces', { detail: 'compact' });
    const list = Array.isArray(targets) ? targets : targets?.surfaces || [];
    print(JSON.stringify({ total: list.length, truncated: false, targets: list }, null, 2));
  }),
};
// system, commands, contracts and docs (cli/discovery.js): os-cfg's own actions.
const DISCOVERY_ACTIONS = {
  'system facts': positional(async options => printData(await callRpc('AgentSystemFactsRpc.getFacts', {}), options)),
  'contracts list': positional((kind, options) => {
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
    const entries = contractEntries(kind, readAgentContractShard(kind)).slice(0, limit).map(({ id, description }) => ({ id, description }));
    if (options.json) print(JSON.stringify({ schemaVersion: 1, kind, entries }, null, 2));
    else for (const entry of entries) print(`${entry.id}${entry.description ? `\t${entry.description}` : ''}`);
  }),
  'contracts search': positional((query, options) => {
    const needle = String(query || '').trim().toLocaleLowerCase();
    if (needle.length < 2 || needle.length > 160) throw new Error('Contract query must contain 2-160 characters');
    const kinds = options.kind ? [options.kind] : ['cli', 'rpc', 'apps', 'ui'];
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    // Words, not one substring ("record my voice" finds a microphone capture): src/core/contract-search.js.
    const all = kinds.flatMap((kind) => contractEntries(kind, readAgentContractShard(kind)).map(({ id, description }) => ({ kind, id, description })));
    const matches = rankContracts(all, needle, limit);
    if (options.json) print(JSON.stringify({ schemaVersion: 1, query, matches }, null, 2));
    else for (const match of matches) print(`${match.kind}:${match.id}${match.description ? `\t${match.description}` : ''}`);
  }),
  'contracts describe': positional((reference, options) => {
    const separator = reference.indexOf(':');
    if (separator < 1) throw new Error('Contract reference must be kind:id');
    const kind = reference.slice(0, separator);
    const id = reference.slice(separator + 1);
    const match = contractEntries(kind, readAgentContractShard(kind)).find(item => item.id === id);
    if (!match) throw new Error(`Unknown AppMageOS agent contract: ${reference}`);
    print(JSON.stringify(options.json ? { schemaVersion: 1, kind, ...match.contract } : match.contract, null, 2));
  }),
  'contracts app': positional((appId, options) => {
    const match = contractEntries('apps', readAgentContractShard('apps')).find(item => item.id === appId);
    if (!match) throw new Error(`Unknown built-in AppMageOS application: ${appId}`);
    print(JSON.stringify(options.json ? { schemaVersion: 1, kind: 'app', ...match.contract } : match.contract, null, 2));
  }),
  'docs list': positional(options => {
    const manifest = readAgentDocsManifest();
    if (options.json) {
      print(JSON.stringify({ schemaVersion: manifest.schemaVersion, version: manifest.version, topics: manifest.topics }, null, 2));
      return;
    }
    for (const topic of manifest.topics) print(`${topic.id}\t${topic.route}\t${topic.path}`);
  }),
  'docs sources': positional((reference, options) => {
    const manifest = readAgentDocsManifest();
    const topic = reference
      ? manifest.topics.find(item => item.id === reference || item.path === reference)
      : null;
    if (reference && !topic) throw new Error(`Unknown AppMageOS agent documentation topic: ${reference}`);
    const data = topic
      ? { topic: { id: topic.id, path: topic.path }, sources: topic.sources || [], roots: manifest.sourceRoots }
      : { sources: manifest.sourceRoots };
    if (options.json) print(JSON.stringify({ schemaVersion: 1, ...data }, null, 2));
    else if (topic) {
      for (const source of topic.sources || []) print(`${source.root}:${source.path}${source.symbols?.length ? `\t${source.symbols.join(',')}` : ''}`);
    } else {
      for (const source of manifest.sourceRoots) print(`${source.id}\t${source.path}\t${source.description}`);
    }
  }),
  'docs show': positional((reference, options) => {
    const { topic, content } = resolveAgentDocTopic(reference);
    if (options.json) print(JSON.stringify({ schemaVersion: 1, topic, content }, null, 2));
    else print(content.trimEnd());
  }),
  'docs search': positional((query, options) => {
    const normalized = String(query || '').trim().toLocaleLowerCase();
    if (normalized.length < 2 || normalized.length > 160) throw new Error('Documentation search query must contain 2-160 characters');
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    const manifest = readAgentDocsManifest();
    const matches = [];
    for (const topic of manifest.topics) {
      if (!/^[A-Za-z0-9._-]+\.md$/u.test(topic.path)) continue;
      const lines = readFileSync(join(AGENT_DOCS_ROOT, topic.path), 'utf8').split('\n');
      for (let index = 0; index < lines.length && matches.length < limit; index += 1) {
        if (!lines[index].toLocaleLowerCase().includes(normalized)) continue;
        matches.push({ topicId: topic.id, path: topic.path, line: index + 1, text: lines[index].trim().slice(0, 300) });
      }
      if (matches.length >= limit) break;
    }
    if (options.json) print(JSON.stringify({ schemaVersion: 1, query, truncated: matches.length >= limit, matches }, null, 2));
    else for (const match of matches) print(`${match.topicId}:${match.line}\t${match.text}`);
  }),
  'commands': positional(options => {
    const tree = serializeCommand(program);
    const commands = flattenCommandTree(tree);
    const selected = options.category
      ? commands.filter(command => command.path === options.category || command.path.startsWith(`${options.category} `))
      : commands;
    if (options.category && selected.length === 0) {
      throw new Error(`Unknown os-cfg category: ${options.category}`);
    }
    if (options.json) {
      print(JSON.stringify({
        schemaVersion: 1,
        command: 'os-cfg',
        category: options.category || null,
        commands: selected,
        ...(leftOutCommands().length ? { leftOut: leftOutCommands() } : {})
      }, null, 2));
      return;
    }
    for (const command of selected) {
      print(`${command.path}${command.description ? `\t${command.description}` : ''}`);
    }
  }),
};
const workflowOrRef = (ref, options) => (options.workflow ? { workflow: jsonOption(options.workflow, '--workflow') } : workflowInput(ref));
const WORKFLOW_ACTIONS = {
  'workflow create': positional(async (file, options) => workflowResult(await callRpc('WorkflowRpc.create', { workflow: (await workflowInput(file)).workflow, ...(options.replace ? { replace: true } : {}) }), options)),
  // --workflow '<json>' (the Assistant's form) instead of an id or a file.
  'workflow validate': positional(async (ref, options) => workflowResult(await callRpc('WorkflowRpc.validate', await workflowOrRef(ref, options)), options)),
  'workflow dry-run': positional(async (ref, options) => workflowResult(await callRpc('WorkflowRpc.dryRun', { ...(await workflowOrRef(ref, options)),
    ...(options.event ? { event: jsonOption(options.event, '--event') } : {}), ...(options.context ? { context: jsonOption(options.context, '--context') } : {}),
    ...(options.mocks ? { mocks: jsonOption(options.mocks, '--mocks') } : {}), ...(options.answers ? { answers: jsonOption(options.answers, '--answers') } : {}) }), options)),
  'workflow approve': positional(async (id, options) => {
    const { digest } = await callRpc('WorkflowRpc.show', { id });
    return workflowResult(await callRpc('WorkflowRpc.approve', { id, ...(digest ? { digest } : {}) }), options);
  }),
  'workflow run': positional(async (id, options) => workflowResult(await callRpc('WorkflowRpc.run', { id, ...(options.event ? { event: jsonOption(options.event, '--event') } : {}),
    ...(options.context ? { context: jsonOption(options.context, '--context') } : {}), ...(options.waitMs !== undefined ? { waitMs: Number(options.waitMs) } : {}) }, 70000), options)),
  'workflow run show': positional(async (runId, options) => workflowResult(await callRpc('WorkflowRpc.runShow', { runId, ...(options.full ? { full: true } : {}) }), options)),
  'workflow list': positional(async options => workflowResult(await callRpc('WorkflowRpc.list', {}), options)),
  'workflow show': positional(async (id, options) => workflowResult(await callRpc('WorkflowRpc.show', { id }), options)),
  'workflow delete': positional(async (id, options) => workflowResult(await callRpc('WorkflowRpc.remove', { id }), options)),
  'workflow pause': positional(async (runId, options) => workflowResult(await callRpc('WorkflowRpc.pause', { runId }), options)),
  'workflow resume': positional(async (runId, options) => workflowResult(await callRpc('WorkflowRpc.resume', { runId, ...(options.answer !== undefined ? { answer: options.answer } : {}) }), options)),
  'workflow cancel': positional(async (runId, options) => workflowResult(await callRpc('WorkflowRpc.cancel', { runId }), options)),
  'workflow runs': positional(async (workflowId, options) => workflowResult(await callRpc('WorkflowRpc.runs', { ...(workflowId ? { workflowId } : {}), ...(options.active ? { active: true } : {}),
    ...(options.status ? { status: options.status } : {}), ...(options.since ? { since: options.since } : {}), ...(options.limit ? { limit: Number(options.limit) } : {}) }), options)),
  'thread send': positional(async (threadId, text, options) => workflowResult(await callRpc('WorkflowRpc.sendToThread', { ...(threadId ? { threadId } : {}), ...(options.title ? { title: options.title } : {}), text,
    ...(options.data ? { data: jsonOption(options.data, '--data') } : {}) }), options)),
  'thread new': positional(async options => workflowResult(await callRpc('WorkflowRpc.newThread', { title: options.title, agenda: options.agenda, ...(options.data ? { data: jsonOption(options.data, '--data') } : {}) }), options)),
};
const CREATE_ACTIONS = {
  'create capabilities': positional(options => creatorCall('capabilities', {}, options)),
  'create schema': positional((name, options) => creatorCall('schemas', { name }, options)),
  'create inventory': positional(options => creatorCall('inventory', { options: { kind: options.kind, phase: options.phase, status: options.status, limit: Number(options.limit) } }, options)),
  'create context': positional((phase, options) => creatorCall('context', { projectId: options.project, phase, taskId: options.task, artifactKind: options.kind }, options)),
  'create doctor': positional(options => creatorCall('doctor', {}, options)),
};
// agent and web (cli/agent.js): os-cfg's actions -- the permission profiles, and the same triggers,
// sub-agents and web search the Assistant uses, through AiAgentRpc.
const AGENT_ACTIONS = {
  'agent profiles list': positional(async options => {
    const r = await callRpc('AiAgentRpc.listPermissionProfiles', {});
    if (options.json) return print(JSON.stringify(r, null, 2));
    for (const p of r.profiles) print(`${p.id === r.defaultId ? '*' : ' '} ${p.id.padEnd(24)} ${p.name}${p.builtIn ? ' (built in)' : ''} -- ${p.rules.length} rules`);
  }),
  'agent profiles show': positional(async id => {
    const r = await callRpc('AiAgentRpc.listPermissionProfiles', {});
    const profile = r.profiles.find(p => p.id === id);
    if (!profile) throw new Error(`No profile "${id}"`);
    print(JSON.stringify(profile, null, 2));
  }),
  'agent profiles save': positional(async (file, options) => printData(await callRpc('AiAgentRpc.savePermissionProfile', { profile: JSON.parse(await readFile(file, 'utf8')) }), options)),
  'agent profiles duplicate': positional(async (id, options) => printData(await callRpc('AiAgentRpc.duplicatePermissionProfile', { id, newId: options.newId, name: options.name }), options)),
  'agent profiles remove': positional(async (id, options) => printData(await callRpc('AiAgentRpc.deletePermissionProfile', { id }), options)),
  'agent profiles set-default': positional(async (id, options) => printData(await callRpc('AiAgentRpc.setDefaultPermissionProfile', { id }), options)),
  'agent thread show': positional(async (threadId, options) => {
    const r = await callRpc('AiAgentRpc.getThreadPermissionState', { threadId });
    if (options.json) return print(JSON.stringify(r, null, 2));
    print(`profile: ${r.profile.name} (${r.profile.sourceId || r.profile.id})${r.updateAvailable ? ' -- changed since; run "os-cfg agent thread set-profile" to update' : ''}`);
    print(`mode:    ${r.mode}${r.autoFallback ? ' (auto mode fell back to asking)' : ''}`);
    if (r.mode === 'auto') print(`reviewer: ${r.reviewer ? `${r.reviewer.provider}/${r.reviewer.model}` : 'none'}`);
  }),
  'agent thread set-profile': positional(async (threadId, profileId, options) => printData(await callRpc('AiAgentRpc.setThreadPermissionProfile', { threadId, profileId }), options)),
  'agent thread set-mode': positional(async (threadId, mode, options) => printData(await callRpc('AiAgentRpc.setThreadRunMode', { threadId, mode }), options)),
  // The Assistant's wake-up triggers (they run with the session).
  'agent triggers list': positional(async options => {
    const triggers = await callRpc('AiAgentRpc.listTriggers', {});
    if (options.json) return print(JSON.stringify(triggers, null, 2));
    if (!triggers.length) return print('No triggers.');
    for (const t of triggers) {
      const what = t.type === 'monitor' ? `${t.config.source}: ${t.config.command || t.config.path || t.config.unit} /${t.config.pattern}/` : t.type === 'schedule' ? t.config.atISO : (t.config.path || t.config.eventName || t.config.commandMatch || t.config.pid || '');
      print(`${t.enabled ? 'on ' : 'off'} ${t.id}  ${t.type.padEnd(8)} ${what}${t.endReason ? `  (${t.endReason})` : ''}`);
    }
  }),
  'agent triggers cancel': positional(async (triggerId, options) => printData(await callRpc('AiAgentRpc.cancelTrigger', { triggerId }), options)),
  // The Assistant's sub-agents (background agents a conversation started).
  'agent subagents list': positional(async options => {
    const { agents, note } = await callRpc('AiAgentRpc.listSubAgents', { ...(options.thread ? { threadId: options.thread } : {}), includeClosed: !options.open });
    if (note) printError(note);
    if (options.json) return print(JSON.stringify(agents, null, 2));
    if (!agents.length) return print('No sub-agents.');
    for (const a of agents) {
      const progress = a.progress ? `  ${a.progress.percent !== null ? `${a.progress.percent}% ` : ''}${a.progress.text}` : '';
      print(`${a.agentId}  ${a.status.padEnd(16)} ${a.name}  [${a.model || 'thread model'}]  in ${a.rootThreadId}${a.depth > 1 ? ` (depth ${a.depth})` : ''}${progress}`);
    }
  }),
  ...Object.fromEntries(['stop', 'resume', 'close'].map(action => [`agent subagents ${action}`, ({ input, options }) => printData(callRpc('AiAgentRpc.controlSubAgent', { agentId: input.agentId, action,
    ...(input.text ? { text: [].concat(input.text).join(' ') } : {}) }).then(r => r), options)])),
  'web status': positional(async options => {
    const r = await callRpc('AiAgentRpc.getWebToolsStatus', { probe: options.probe !== false });
    if (options.json) return print(JSON.stringify(r, null, 2));
    print(`web tools: ${r.enabled ? 'on' : 'off'}`);
    print(`instance:  ${r.endpoint || '(none)'} (${r.source === 'user' ? 'your own' : 'AppMage service'})`);
    if (r.reachable !== undefined) print(`reachable: ${r.reachable ? 'yes' : `no -- ${r.error}`}${r.unresponsive?.length ? ` (engines not answering: ${r.unresponsive.join(', ')})` : ''}`);
  }),
  'web search': async ({ input, options }) => {
    const r = await callRpc('AiAgentRpc.webSearch', { query: [].concat(input.query).join(' '), ...(options.count ? { count: Number(options.count) } : {}),
      ...(options.category ? { categories: options.category } : {}), ...(options.language ? { language: options.language } : {}), ...(options.timeRange ? { timeRange: options.timeRange } : {}) });
    if (options.json || !r.ok) return print(JSON.stringify(r, null, 2));
    for (const item of r.results) print(`${item.n}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ''}`);
    if (r.note) print(r.note);
  },
  'web fetch': async ({ input, options }) => {
    // A download goes into the Assistant's workspace; os-cfg reads pages as text.
    if (options.mode === 'download') throw Object.assign(new Error('os-cfg web fetch reads a page as text; download the file with curl.'), { code: 'INVALID_ARGS' });
    const r = await callRpc('AiAgentRpc.webFetch', { url: input.url, ...(options.maxChars ? { maxChars: Number(options.maxChars) } : {}) });
    if (options.json || !r.ok) return print(JSON.stringify(r, null, 2));
    print(r.content);
  },
};
const CLI_PRINT = { ...ACCOUNTS_PRINT, ...CONTACTS_PRINT, ...CALENDAR_PRINT, ...CHAT_PRINT, ...MEDIA_PRINT, ...RECORD_WALLPAPER_PRINT };
// A namespace's default terminal form, where its commands have no printer of their own.
const CLI_PRINT_GROUP = { projects: (data) => printData(data), machines: (data) => printData(data), automate: (data) => printData(data), app: (data) => printData(data) };
CLI_PRINT['app open'] = (_data, input) => print(`Launched application: ${input.appId}`);
const CLI_ACTIONS = { ...LOCAL_ADMIN_ACTIONS, ...AGENT_ACTIONS, ...CREATE_ACTIONS, ...WORKFLOW_ACTIONS, ...DISCOVERY_ACTIONS, ...AVATAR_ACTIONS, ...UI_RPC_ACTIONS, ...STUDIO_ACTIONS, ...ACCOUNTS_ACTIONS, ...AUTOMATE_ACTIONS, 'projects commands': namespaceCommands('projects') };

/** A CLI-shape command: its one RPC, printed. */
async function cliRun(spec, method, params, options, path, { input, group }) {
  if (group.namespace === 'studio') return studioRun(spec, method, params, options, path, { input });
  const envelope = await callRpc(`${spec.rpcClass || group.rpcClass}.${method}`, params, spec.timeoutMs);
  return printShared(path, envelope, options, input);
}

function printShared(path, value, options, input) {
  const failed = value && typeof value === 'object' && value.ok === false;
  if (failed) process.exitCode = 2;
  const printer = CLI_PRINT[path] || CLI_PRINT_GROUP[path.split(' ')[0]];
  if (options.json || failed || !printer) return print(JSON.stringify(value, null, 2));
  return printer(value && typeof value === 'object' && 'ok' in value && 'data' in value ? value.data : value, input);
}

let sharedRegistry = null;
/** A pack-shape command: resolved by the os tool's own registry, its RPC operations run here, in order. */
async function cliResolve(path, input, options) {
  sharedRegistry ||= createCommandRegistry();
  // A command that reads before it decides (accounts status) reads here the same way.
  const readRpc = (method, params) => callRpc(method, params);
  const out = await sharedRegistry.resolve({ cmd: path, args: input }, { grants: ['*'], homeDir: process.env.HOME, readRpc });
  if (out.result) return printShared(path, out.result, options, input);
  if (out.run) throw Object.assign(new Error(`${path} runs only inside an Assistant thread`), { code: 'ASSISTANT_ONLY' });
  const results = [];
  for (const op of out.ops || []) {
    if (op.tool !== 'os_rpc_call') throw Object.assign(new Error(`${path} needs the Assistant's ${op.tool} tool; it runs only inside an Assistant thread`), { code: 'ASSISTANT_ONLY' });
    results.push(await callRpc(op.args.method, op.args.params || {}));
  }
  return printShared(path, results.length === 1 ? results[0] : results, options, input);
}

registerCliGroups(program, CLI_GROUPS, { run: cliRun, resolve: cliResolve, actions: CLI_ACTIONS });
for (const { path, reason } of leftOutCommands()) printError(`os-cfg ${path} is left out, its definition is wrong: ${reason}`);

overrideHelp(program);


if (process.argv.length === 2 || process.argv[2] === 'help' || process.argv[2] === '--help' || process.argv[2] === '-h') {
    program.outputHelp();
    process.exit(0);
}

program.parseAsync(process.argv)
  .then(() => {
    if (process.exitCode == null) process.exitCode = 0;
  })
  .catch(err => {
    if (err.code) printError(JSON.stringify({ ok: false, code: err.code, error: err.message }));
    else printError(err);
    process.exitCode = 1;
  });
