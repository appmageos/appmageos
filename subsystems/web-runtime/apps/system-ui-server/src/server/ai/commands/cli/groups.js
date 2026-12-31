// Every os-cfg / os tool command group (CliGroup.js), in os-cfg's order. Plain specs only: no zod
// and no registry, so effects.js and os-cfg can read them without the pack machinery.
import { STUDIO_CLI } from "./studio.js";
import { PROJECTS_CLI } from "./projects.js";
import { MACHINES_CLI } from "./machines.js";
import { ACCOUNTS_CLI } from "./accounts.js";
import { VOIP_CLI, CALL_CLI } from "./voip.js";
import { AUTOMATE_CLI } from "./automate.js";
import { APP_CLI } from "./app.js";
import { UI_CLI } from "./ui.js";
import { RPC_CLI } from "./rpc.js";
import { CONTACTS_CLI } from "./contacts.js";
import { CALENDAR_CLI } from "./calendar.js";
import { CHAT_CLI } from "./chat.js";
import { MEDIA_CLI } from "./media.js";
import { RECORD_CLI } from "./record.js";
import { WALLPAPER_CLI } from "./wallpaper.js";
import { AVATAR_CLI } from "./avatar.js";
import { SYSTEM_CLI, COMMANDS_CLI, CONTRACTS_CLI, DOCS_CLI } from "./discovery.js";
import { WORKFLOW_CLI, THREAD_CLI } from "./workflow.js";
import { CREATE_CLI } from "./create.js";
import { AGENT_CLI, WEB_CLI, MEMORY_CLI } from "./agent.js";
import { FILES_CLI, SHELL_CLI, VOICE_CLI } from "./work.js";
import { CONTROLS_CLI } from "./controls.js";
import { MONITORS_CLI } from "./monitors.js";
import { POWER_CLI } from "./power.js";
import { SECRETS_CLI, ADMIN_CLI } from "./secrets.js";
import { ACCOUNT_CLI } from "./account.js";
import { DEVICE_CLI } from "./device.js";
import { MESH_CLI } from "./mesh.js";
import { DISK_CLI } from "./disk.js";
import { AUTOLOGIN_CLI, USER_CLI, SUBSYSTEM_CLI, RELOAD_CLI, MEM_CLI } from "./local-admin.js";

export const CLI_GROUPS = Object.freeze([AUTOLOGIN_CLI, USER_CLI, SUBSYSTEM_CLI, RELOAD_CLI, RPC_CLI, UI_CLI, MEM_CLI, ACCOUNTS_CLI, VOIP_CLI, CALL_CLI, MACHINES_CLI, AUTOMATE_CLI, APP_CLI, CONTACTS_CLI, CALENDAR_CLI, CHAT_CLI, MEDIA_CLI, RECORD_CLI, WALLPAPER_CLI, AVATAR_CLI, SYSTEM_CLI, COMMANDS_CLI, CONTRACTS_CLI, DOCS_CLI, WORKFLOW_CLI, THREAD_CLI, CREATE_CLI, AGENT_CLI, WEB_CLI, PROJECTS_CLI, STUDIO_CLI,
  FILES_CLI, SHELL_CLI, VOICE_CLI, MEMORY_CLI, CONTROLS_CLI, MONITORS_CLI, POWER_CLI, SECRETS_CLI, ADMIN_CLI, ACCOUNT_CLI, DEVICE_CLI, MESH_CLI, DISK_CLI]);
