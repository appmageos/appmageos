// Files, the terminal and the voice call -- the Assistant's own, behind the one `os` tool and
// defined once with the rest (CliGroup.js). Files and the terminal run through the existing sandbox,
// file scope and approvals.
import { z } from "zod";
import os from "node:os";
import nodePath from "node:path";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

// The files a file command changes, for locks and the change log (effects.js).
const fileTargets = (a) => (a?.path ? `file:${a.path}` : Array.isArray(a?.paths) ? a.paths.map((p) => `file:${p}`).join(",") : null);

// The Assistant's own file tools: scoped to its workspace and grants, with its sandbox and approvals.
const FILES = { surface: "assistant-only", reason: "The Assistant's scoped file tools (its workspace, grants and sandbox); a person in a terminal has the shell's own commands." };
const SHELL = { surface: "assistant-only", reason: "The Assistant's terminal jobs, sandboxed and approved; os-cfg runs in a shell already." };
const VOICE = { surface: "assistant-only", reason: "Acts on the live voice call of the conversation (its card, its goodbye, Spark); a terminal has none." };

const paths = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).transform((v) => (Array.isArray(v) ? v : [v]));
/**
 * Several paths written in one string ("files read ~/a b.pdf ~/c d.pdf", or one path value holding them), as one
 * read of a folder's files is sent: split before each "/" or "~/" that starts a path after a space, when every piece is
 * a path. s07 (2026-12-11): ten invoices with spaces in their names, read in one call, became one missing file; the
 * voice turn read them one by one, ran out of steps and handed the email to a helper.
 */
export function splitJoinedPaths(value) {
  const pieces = String(value).trim().split(/\s+(?=~\/|\/)/u);
  return pieces.length > 1 && pieces.every((p) => /^(?:~\/|\/)[^\s/]/u.test(p)) ? pieces : [value];
}
const readPaths = paths.transform((list) => list.flatMap(splitJoinedPaths));
/** Spark's gestures and emotions (avatar_control); the voice prompt lists them from here. */
export const SPARK_GESTURES = Object.freeze(["wave", "double_wave", "warm_welcome", "salute", "namaste", "thumbs_up", "nod", "shake_head", "cheer", "bow", "shrug", "ponder", "look_around", "dance", "celebrate", "victory", "takeoff_dive"]);
export const SPARK_EMOTIONS = Object.freeze(["happy", "Excited", "HeartEyes", "Thinking", "Surprised", "relaxed", "Sleepy", "EvilGrin", "angry", "Warning", "sad", "Cry", "DeadEyes", "Frustrated", "neutral"]);

/** An absolute path: "~/x" and "~" become the user's home (FileManagerRpc takes absolute paths). */
const abs = (p) => (p === "~" ? os.homedir() : p.startsWith("~/") ? nodePath.join(os.homedir(), p.slice(2)) : p);

const jobId = z.string().min(1).describe("Job id from shell run or shell list");

export const FILES_CLI = defineCliGroup({
  namespace: "files",
  description: "Read, find and change files (several in one call)",
  commands: {
    read: { ...FILES, risk: "read", effect: { effect: "read" },
      description: "Read files as text for you; on screen: find quick look; in its app: DesktopAppRegistryRpc.openFile",
      intents: ["read the document", "what does the pdf say", "notes file", "read my file to me"],
      args: z.object({ paths: readPaths }),
      positional: ["paths"],
      examples: [{ cmd: "files read ~/notes.md" }, { args: { paths: ["~/a.txt", "~/b.txt"] } }],
      to: (a) => ({ ops: a.paths.map((path) => ({ tool: "read_file", args: { path } })) }),
    },
    list: { ...FILES, risk: "read", effect: { effect: "read" }, description: "List a folder", intents: ["what is in my downloads", "list the folder", "what files are on my desktop", "files in"], args: z.object({ path: z.string().default("~") }), positional: ["path"], to: (a) => ({ tool: "list_directory", args: a }) },
    find: { ...FILES, risk: "read", effect: { effect: "read" },
      description: "Search inside files for text or a regex (contents, not names)",
      intents: ["find text in files", "grep", "where in the code", "which file mentions"],
      args: z.object({ text: z.string().min(1), path: z.string().optional(), regex: z.boolean().optional() }),
      positional: ["text"],
      examples: [{ cmd: "files find TODO --path ~/Projects/app" }],
      to: (a) => ({ tool: "search_files", args: { query: a.text, ...(a.path ? { path: a.path } : {}), ...(a.regex ? { regex: true } : {}) } }),
    },
    named: { ...FILES, risk: "read", effect: { effect: "read" },
      description: "Find files by name (case-insensitive; * and ? are wildcards)",
      intents: ["find files named", "files called", "where is the file", "where did I save the file", "find the pdf", "file name"],
      args: z.object({ name: z.string().min(1), path: z.string().optional() }),
      positional: ["name"],
      examples: [{ cmd: "files named invoice --path ~/Documents" }, { cmd: "files named *.pdf" }],
      to: (a) => ({ tool: "search_files", args: { query: a.name, names: true, ...(a.path ? { path: a.path } : {}) } }),
    },
    write: { ...FILES, risk: "destructive", effect: { effect: "destructive", target: fileTargets }, description: "Create or replace a file", intents: ["save it to a file", "create a file", "write a note", "make a file called", "a file that says", "make a text file", "new file in the folder"], examples: [{ args: { path: "~/notes/todo.md", content: "- call the bank\n" } }], args: z.object({ path: z.string().min(1), content: z.string() }), to: (a) => ({ tool: "write_file", args: a }) },
    // Without these, "make a folder", "move it into Archive" and "copy it" went
    // to guessed RPC arguments, a fake placeholder file, or a background agent.
    mkdir: { allowance: asksAgain("belongs with moving and copying files, which ask each time"), ...FILES, risk: "local-write", effect: { effect: "change", target: fileTargets },
      description: "Make a new folder (its parent must exist)",
      intents: ["make a new folder", "create a folder", "add a folder", "make a folder called", "new folder inside"],
      args: z.object({ path: z.string().min(1).describe("The new folder, e.g. ~/Documents/Receipts") }),
      positional: ["path"],
      examples: [{ cmd: "files mkdir ~/Documents/Receipts" }],
      to: (a) => { const p = abs(a.path).replace(/\/+$/u, ""); return { rpc: "FileManagerRpc.createDirectory", params: { parentPath: nodePath.dirname(p), name: nodePath.basename(p) } }; },
    },
    move: { allowance: asksAgain("a file moved or copied to the right place starts by itself or changes what a program does"), ...FILES, risk: "local-write", effect: { effect: "change", target: fileTargets },
      sameAction: { "FileManagerRpc.trashPaths": "Only when the folder is the Trash, and that call is then judged as itself: it asks as files delete does." },
      description: "Move files or folders into a folder (never replaces one already there)",
      intents: ["move the file", "move the file into the folder", "move it to the archive", "put the file in the folder"],
      args: z.object({ paths, to: z.string().min(1).describe("The folder they go into") }),
      positional: ["paths", "to"],
      examples: [{ cmd: "files move ~/Documents/report.md ~/Documents/Archive" }],
      // Moving into the Trash folder is trashing: the Trash's own move keeps a unique name and the
      // restore info (a plain move failed on "notes.txt already exists" there and was retried).
      to: (a) => (/\/\.local\/share\/Trash(\/|$)|^~?\/?trash$/iu.test(abs(a.to)) || /^trash$/iu.test(String(a.to).trim())
        ? { ops: [{ rpc: "FileManagerRpc.trashPaths", params: { paths: a.paths.map(abs) } }] }
        : { ops: a.paths.map((p) => ({ rpc: "FileManagerRpc.renameOrMove", params: { sourcePath: abs(p), targetPath: nodePath.join(abs(a.to), nodePath.basename(abs(p))) } })) }),
    },
    copy: { allowance: asksAgain("a file moved or copied to the right place starts by itself or changes what a program does"), ...FILES, risk: "local-write", effect: { effect: "change", target: fileTargets },
      description: "Copy files or folders into a folder (never replaces one already there)",
      intents: ["copy the file", "copy the files to the usb stick", "copy the file into the folder", "make a copy in the folder", "duplicate the file"],
      args: z.object({ paths, to: z.string().min(1).describe("The folder the copies go into") }),
      positional: ["paths", "to"],
      examples: [{ cmd: "files copy ~/Documents/report.md ~/Documents/Archive" }],
      to: (a) => ({ rpc: "FileManagerRpc.copyOrMove", params: { sourcePaths: a.paths.map(abs), targetDirectory: abs(a.to), isMove: false } }),
    },
    // 2026-12-10 default b2: "zip last month's invoices" had no command, so the model tried to make
    // a folder named November_Invoices.zip (the reviewer stopped it and asked the person).
    zip: { allowance: asksAgain("belongs with moving and copying files, which ask each time"), ...FILES, risk: "local-write", effect: { effect: "change", target: (a) => (a?.to ? `file:${a.to}` : null) },
      description: "Zip files or folders of one folder into a NEW archive (.zip, .tar.gz or .tar.xz; never replaces one)",
      intents: ["zip the files", "zip up the folder", "compress the files", "make a zip of", "put them in a zip", "archive the files"],
      args: z.object({ paths, to: z.string().min(1).describe("The new archive, e.g. ~/Documents/November invoices.zip") }),
      positional: ["paths", "to"],
      // The archive task's id and path: the new file is what it proves (compressPaths makes it).
      evidence: "result",
      examples: [{ args: { paths: ["~/Documents/Invoices/a.pdf", "~/Documents/Invoices/b.pdf"], to: "~/Documents/Invoices/November invoices.zip" } }],
      to: (a) => {
        const target = abs(a.to);
        const format = /\.tar\.gz$/iu.test(target) ? "tar.gz" : /\.tar\.xz$/iu.test(target) ? "tar.xz" : "zip";
        const archivePath = format === "zip" && !/\.zip$/iu.test(target) ? `${target}.zip` : target;
        return { rpc: "FileManagerRpc.compressPaths", params: { paths: a.paths.map(abs), archivePath, format } };
      },
    },
    rename: { allowance: asksAgain("a file moved or copied to the right place starts by itself or changes what a program does"), ...FILES, risk: "local-write", effect: { effect: "change", target: fileTargets },
      description: "Rename a file or folder in place",
      intents: ["rename the file", "call the file", "change the file name"],
      args: z.object({ path: z.string().min(1), name: z.string().min(1).describe("The new name, without a folder") }),
      positional: ["path", "name"],
      examples: [{ cmd: "files rename ~/Documents/notes.txt shopping.txt" }],
      to: (a) => ({ rpc: "FileManagerRpc.renameOrMove", params: { sourcePath: abs(a.path), targetPath: nodePath.join(nodePath.dirname(abs(a.path)), nodePath.basename(a.name)) } }),
    },
    edit: { ...FILES, risk: "destructive", effect: { effect: "destructive", target: fileTargets },
      description: "Replace exact, unique text in a file (several edits in order)",
      intents: ["change the file", "fix the config", "replace text"],
      args: z.object({ path: z.string().min(1), edits: z.array(z.object({ find: z.string().min(1), replace: z.string() })).min(1) }),
      examples: [{ args: { path: "~/app/config.json", edits: [{ find: "\"debug\": false", replace: "\"debug\": true" }] } }],
      to: (a) => ({ ops: a.edits.map((e) => ({ tool: "edit_file", args: { path: a.path, find: e.find, replace: e.replace } })) }),
    },
    delete: { ...FILES, risk: "destructive", effect: { effect: "destructive", target: fileTargets }, description: "Delete files", intents: ["delete the file", "remove the file", "get rid of the file", "throw the file away", "trash the file", "erase the file", "move it to the trash"], examples: [{ cmd: "files delete ~/Downloads/old-installer.iso" }], args: z.object({ paths }), positional: ["paths"], to: (a) => ({ ops: a.paths.map((path) => ({ tool: "delete_file", args: { path } })) }) },
    grant: { allowance: asksAgain("widens what the Assistant may reach"), ...FILES, risk: "local-write", effect: { effect: "change" }, description: "Ask to use another folder in this conversation", examples: [{ cmd: "files grant ~/Projects/site" }], args: z.object({ path: z.string().min(1) }), positional: ["path"], to: (a) => ({ tool: "grant_file_scope", args: a }) },
  },
});

export const SHELL_CLI = defineCliGroup({
  namespace: "shell",
  description: "Your sandboxed terminal (bash): run commands, manage jobs",
  docs: "agent.permissions",
  commands: {
    run: { ...SHELL, risk: "destructive", effect: { effect: "destructive" },
      description: "Run a command; returns its output, or a job id if it keeps running",
      intents: ["run the command", "in the terminal", "install the package", "run the script"],
      args: z.object({
        command: z.string().min(1).describe("Plain words and whole paths (~/x): $NAME, *, \\, .. and 2>/dev/null make the person be asked. Prefer an os command where there is one"),
        cwd: z.string().optional().describe("Folder it runs in, as a whole path; give it when the command names files or programs there"),
        waitMs: z.number().int().optional().describe("How long to wait before returning a job id"),
        unsandboxed: z.boolean().optional().describe("Ask to run outside the sandbox"),
        secretEnv: z.record(z.string()).optional().describe("ENV_NAME: keyring secret name"),
      }),
      positional: ["command"],
      examples: [{ args: { command: "ls -la ~/Downloads | head" } }],
      to: (a) => ({ tool: "run_shell_command", args: { command: a.command, ...(a.cwd ? { cwd: a.cwd } : {}), ...(a.waitMs ? { yield_ms: a.waitMs } : {}), ...(a.unsandboxed ? { unsandboxed: true } : {}), ...(a.secretEnv ? { secret_env: a.secretEnv } : {}) } }),
    },
    type: { ...SHELL, risk: "destructive", effect: { effect: "destructive" },
      description: "Type text or keys into a running job",
      examples: [{ args: { jobId: "j3", text: "y", keys: ["enter"] } }],
      args: z.object({ jobId, text: z.string().optional(), keys: z.array(z.string()).optional().describe("enter, tab, escape, ctrl-c, up, down, ..."), waitMs: z.number().int().optional() }),
      to: (a) => ({ tool: "shell_write_stdin", args: { job_id: a.jobId, ...(a.text !== undefined ? { text: a.text } : {}), ...(a.keys ? { keys: a.keys } : {}), ...(a.waitMs ? { wait_ms: a.waitMs } : {}) } }),
    },
    status: { ...SHELL, risk: "read", effect: { effect: "read" }, description: "A job's new output", examples: [{ cmd: "shell status j3" }], args: z.object({ jobId, waitMs: z.number().int().optional() }), positional: ["jobId"], to: (a) => ({ tool: "shell_read_output", args: { job_id: a.jobId, ...(a.waitMs ? { wait_ms: a.waitMs } : {}) } }) },
    list: { ...SHELL, risk: "read", effect: { effect: "read" }, description: "This conversation's jobs", to: () => ({ tool: "shell_list_jobs", args: {} }) },
    kill: { allowance: asksAgain("ends something that is running"), ...SHELL, risk: "local-write", effect: { effect: "change" }, description: "Stop a running terminal job", examples: [{ cmd: "shell kill j3" }], args: z.object({ jobId }), positional: ["jobId"], to: (a) => ({ tool: "shell_kill_job", args: { job_id: a.jobId } }) },
  },
});

export const VOICE_CLI = defineCliGroup({
  namespace: "voice",
  description: "This voice call: end it, show things on the card, move Spark",
  commands: {
    end: { allowance: asksAgain("part of a live conversation, not repeated work on files"), ...VOICE, risk: "local-write", effect: { effect: "change" },
      description: "Say goodbye and end the call; the card closes",
      intents: ["bye", "goodbye", "close", "dismiss", "close yourself", "go away", "hang up", "stop listening", "that's all", "hide"],
      args: z.object({ goodbye: z.string().min(1) }),
      positional: ["goodbye"],
      examples: [{ cmd: "voice end \"Okay, talk soon.\"" }],
      to: (a) => ({ tool: "end_voice", args: a }),
    },
    show: { allowance: asksAgain("part of a live conversation, not repeated work on files"), ...VOICE, risk: "local-write", effect: { effect: "change" },
      description: "Show a list, table, text, code, link, file or image on the card (to copy: ClipboardRpc.write)",
      intents: ["show that on the card", "put it on screen", "display the list"],
      // Items as objects ({keys, action}) and a missing kind were refused, and the call was spent
      // again (2026-12-06): one item becomes "its values joined", a list is the kind when items come.
      args: z.preprocess(cardArgs, z.object({ title: z.string().min(1), kind: z.enum(["list", "table", "text", "code", "link", "file", "image"]), items: z.array(z.string()).optional(), rows: z.array(z.array(z.string())).optional(), text: z.string().optional(), url: z.string().optional(), path: z.string().optional() })),
      examples: [{ args: { title: "Today", kind: "list", items: ["10:00 Standup", "13:00 Lunch with Priya"] } }],
      to: (a) => ({ tool: "show", args: a }),
    },
    spark: { allowance: asksAgain("part of a live conversation, not repeated work on files"), ...VOICE, risk: "local-write", effect: { effect: "change" },
      description: "Spark gestures, shows an emotion, appears or hides",
      intents: ["wave", "dance", "spark"],
      args: z.object({ do: z.enum(["gesture", "emotion", "show", "hide"]), name: z.string().optional().describe(`Gesture: ${SPARK_GESTURES.join(", ")}. Emotion: ${SPARK_EMOTIONS.join(", ")}`) })
        .refine((a) => !["gesture", "emotion"].includes(a.do) || Boolean(a.name), "gesture and emotion need name"),
      positional: ["do", "name"],
      examples: [{ cmd: "voice spark gesture wave" }],
      to: (a) => ({ tool: "avatar_control", args: a.do === "gesture" ? { action: "gesture", gesture: a.name } : a.do === "emotion" ? { action: "emotion", emotion: a.name } : { action: a.do } }),
    },
  },
});

/** voice show's arguments as models send them: object items flattened, the kind inferred. */
export function cardArgs(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out = { ...input };
  const flat = (item) => (item && typeof item === "object" ? Object.values(item).filter((v) => v !== null && v !== undefined && typeof v !== "object").map(String).join(": ") : String(item));
  if (Array.isArray(out.items)) out.items = out.items.map(flat);
  if (Array.isArray(out.rows)) out.rows = out.rows.map((row) => (Array.isArray(row) ? row.map((c) => (c && typeof c === "object" ? flat(c) : String(c ?? ""))) : row && typeof row === "object" ? Object.values(row).map((c) => String(c ?? "")) : [String(row)]));
  if (!out.kind) out.kind = out.rows ? "table" : out.items ? "list" : out.url ? "link" : out.path ? "file" : out.text ? "text" : out.kind;
  if (!out.title && out.kind) out.title = out.kind === "list" ? "List" : out.kind[0].toUpperCase() + out.kind.slice(1);
  return out;
}
