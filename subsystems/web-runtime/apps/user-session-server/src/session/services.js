import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {APPLICATION_BACKENDS} from "../../../system-ui-server/src/server/application-backends.generated.js";
import {registerApplicationBackends} from "./ApplicationBackends.js";
import AuthRpc from "../../../system-ui-server/src/server/rpc/AuthRpc.js.transpiled.mjs";
import OSConfigurationRpc from "../../../system-ui-server/src/server/rpc/OSConfigurationRpc.js.transpiled.mjs";
import OSElevationRpc from "../../../system-ui-server/src/server/rpc/OSElevationRpc.js.transpiled.mjs";
import SystemRpc from "../../../system-ui-server/src/server/rpc/SystemRpc.js.transpiled.mjs";
import AgentSystemFactsRpc from "../../../system-ui-server/src/server/rpc/AgentSystemFactsRpc.js.transpiled.mjs";
import ThemeRpc from "../../../system-ui-server/src/server/rpc/ThemeRpc.js.transpiled.mjs";
import OmniSearchRpc from "../../../system-ui-server/src/server/rpc/OmniSearchRpc.js.transpiled.mjs";
import DesktopAppRegistryRpc from "../../../system-ui-server/src/server/rpc/DesktopAppRegistryRpc.js.transpiled.mjs";
import DesktopSessionRpc from "../../../system-ui-server/src/server/rpc/DesktopSessionRpc.js.transpiled.mjs";
import SessionEndRpc from "../../../system-ui-server/src/server/rpc/SessionEndRpc.js.transpiled.mjs";
import PowerRpc from "../../../system-ui-server/src/server/rpc/PowerRpc.js.transpiled.mjs";
import DesktopWindowRpc from "../../../system-ui-server/src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";
import NotificationRpc from "../../../system-ui-server/src/server/rpc/NotificationRpc.js.transpiled.mjs";
import TerminalRpc from "../../../system-ui-server/src/server/rpc/TerminalRpc.js.transpiled.mjs";
import WallpaperRpc from "../../../system-ui-server/src/server/rpc/WallpaperRpc.js.transpiled.mjs";
import FileManagerRpc from "../../../system-ui-server/src/server/rpc/FileManagerRpc.js.transpiled.mjs";
import ClipboardRpc from "../../../system-ui-server/src/server/rpc/ClipboardRpc.js.transpiled.mjs";
import AppStateRpc from "../../../system-ui-server/src/server/rpc/AppStateRpc.js.transpiled.mjs";
import LauncherRpc from "../../../system-ui-server/src/server/rpc/LauncherRpc.js.transpiled.mjs";
import UserExtensionRpc from "../../../system-ui-server/src/server/rpc/UserExtensionRpc.js.transpiled.mjs";
import CreationRpc from "../../../system-ui-server/src/server/rpc/CreationRpc.js.transpiled.mjs";
import AppStoreRpc from "../../../system-ui-server/src/server/rpc/AppStoreRpc.js.transpiled.mjs";
import AppMageAccountRpc from "../../../system-ui-server/src/server/rpc/AppMageAccountRpc.js.transpiled.mjs";
import DeviceTrustRpc from "../../../system-ui-server/src/server/rpc/DeviceTrustRpc.js.transpiled.mjs";
import ConnectedDevicesRpc from "../../../system-ui-server/src/server/rpc/ConnectedDevicesRpc.js.transpiled.mjs";
import AccountSyncRpc from "../../../system-ui-server/src/server/rpc/AccountSyncRpc.js.transpiled.mjs";
import CaptureRpc from "../../../system-ui-server/src/server/rpc/CaptureRpc.js.transpiled.mjs";
import OcrRpc from "../../../system-ui-server/src/server/rpc/OcrRpc.js.transpiled.mjs";
import LiveCaptionRpc from "../../../system-ui-server/src/server/rpc/LiveCaptionRpc.js.transpiled.mjs";
import WorkflowRpc from "../../../system-ui-server/src/server/rpc/WorkflowRpc.js.transpiled.mjs";
import MediaPlaybackRpc from "../../../system-ui-server/src/server/rpc/MediaPlaybackRpc.js.transpiled.mjs";
import WeatherRpc from "../../../system-ui-server/src/server/rpc/WeatherRpc.js.transpiled.mjs";
import TaskRunnerRpc from "../../../system-ui-server/src/server/rpc/TaskRunnerRpc.js.transpiled.mjs";
import PlatformRpc from "../../../system-ui-server/src/server/rpc/PlatformRpc.js.transpiled.mjs";
import MachinePolicyRpc from "../../../system-ui-server/src/server/rpc/MachinePolicyRpc.js.transpiled.mjs";
import RemoteSignRpc from "../../../system-ui-server/src/server/rpc/RemoteSignRpc.js.transpiled.mjs";
import AvailabilityRpc from "../../../system-ui-server/src/server/rpc/AvailabilityRpc.js.transpiled.mjs";
import HelpRpc from "../../../system-ui-server/src/server/rpc/HelpRpc.js.transpiled.mjs";
import StorageRpc from "../../../system-ui-server/src/server/rpc/StorageRpc.js.transpiled.mjs";
import SecurityRpc from "../../../system-ui-server/src/server/rpc/SecurityRpc.js.transpiled.mjs";
import FirewallRpc from "../../../system-ui-server/src/server/rpc/FirewallRpc.js.transpiled.mjs";
import DiskRpc from "../../../system-ui-server/src/server/rpc/DiskRpc.js.transpiled.mjs";
import RemovableMediaRpc from "../../../system-ui-server/src/server/rpc/RemovableMediaRpc.js.transpiled.mjs";
import KeyringRpc from "../../../system-ui-server/src/server/rpc/KeyringRpc.js.transpiled.mjs";
import RecoveryKeyRpc from "../../../system-ui-server/src/server/rpc/RecoveryKeyRpc.js.transpiled.mjs";
import DiskProtectionRpc from "../../../system-ui-server/src/server/rpc/DiskProtectionRpc.js.transpiled.mjs";
import SubsystemRpc from "../../../system-ui-server/src/server/rpc/SubsystemRpc.js.transpiled.mjs";
import AppCenterRpc from "../../../system-ui-server/src/server/rpc/AppCenterRpc.js.transpiled.mjs";
import UiControllerRpc from "../../../system-ui-server/src/server/rpc/UiControllerRpc.js.transpiled.mjs";
import SupernetRpc from "../../../system-ui-server/src/server/rpc/SupernetRpc.js.transpiled.mjs";
import MeshRpc from "../../../system-ui-server/src/server/rpc/MeshRpc.js.transpiled.mjs";
import AccountRpc from "../../../system-ui-server/src/server/rpc/AccountRpc.js.transpiled.mjs";
import MailRpc from "../../../system-ui-server/src/server/rpc/MailRpc.js.transpiled.mjs";
import ContactsRpc from "../../../system-ui-server/src/server/rpc/ContactsRpc.js.transpiled.mjs";
import ChatRpc from "../../../system-ui-server/src/server/rpc/ChatRpc.js.transpiled.mjs";
import VoipRpc from "../../../system-ui-server/src/server/rpc/VoipRpc.js.transpiled.mjs";
import AiAgentRpc from "../../../system-ui-server/src/server/rpc/AiAgentRpc.js.transpiled.mjs";
import LocalModelsRpc from "../../../system-ui-server/src/server/rpc/LocalModelsRpc.js.transpiled.mjs";
import RealtimeAiRpc from "../../../system-ui-server/src/server/rpc/RealtimeAiRpc.js.transpiled.mjs";
import VoiceSelectorRpc from "../../../system-ui-server/src/server/rpc/VoiceSelectorRpc.js.transpiled.mjs";
import WakeWordRpc from "../../../system-ui-server/src/server/rpc/WakeWordRpc.js.transpiled.mjs";
import AudioEngineRpc from "../../../system-ui-server/src/server/rpc/AudioEngineRpc.js.transpiled.mjs";
import SurfaceHostRpc from "../../../system-ui-server/src/server/rpc/SurfaceHostRpc.js.transpiled.mjs";
import UpdateRpc from "../../../system-ui-server/src/server/rpc/UpdateRpc.js.transpiled.mjs";
import ProjectsRpc from "../../../system-ui-server/src/server/rpc/ProjectsRpc.js.transpiled.mjs";
import FileIndexRpc from "../../../system-ui-server/src/server/rpc/FileIndexRpc.js.transpiled.mjs";
import ThumbnailRpc from "../../../system-ui-server/src/server/rpc/ThumbnailRpc.js.transpiled.mjs";
import AutomationRpc from "../../../system-ui-server/src/server/rpc/AutomationRpc.js.transpiled.mjs";
import CreatorRpc from "../../../system-ui-server/src/server/rpc/CreatorRpc.js.transpiled.mjs";
import ExperienceRuntimeRpc from "../../../system-ui-server/src/server/rpc/ExperienceRuntimeRpc.js.transpiled.mjs";
import AssetEngineRpc from "../../../system-ui-server/src/server/rpc/AssetEngineRpc.js.transpiled.mjs";
import AppPermissionsRpc from "../../../system-ui-server/src/server/rpc/AppPermissionsRpc.js.transpiled.mjs";
import SitePermissionsRpc from "../../../system-ui-server/src/server/rpc/SitePermissionsRpc.js.transpiled.mjs";
import AppWindowOptionsRpc from "../../../system-ui-server/src/server/rpc/AppWindowOptionsRpc.js.transpiled.mjs";
import AppBackendRpc from "../../../system-ui-server/src/server/rpc/AppBackendRpc.js.transpiled.mjs";

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../system-ui-server/src/server/services");

// Services first paint genuinely needs synchronously -- these get
// `config.eager: true`, so ServiceRegistry.initialize() loads them
// concurrently right after socket bind (see ServiceRegistry.js and
// project/docs/architecture/specs/lazy-service-loader-and-sub-second-desktop-boot.md).
// Everything else auto-discovered below stays lazy: it loads the first time
// something actually calls getService() on it (an RPC, or another eager/
// lazy service's own initialize()), never eagerly just because it exists.
// Keep this set small and reviewable -- it's the one thing that can push
// boot's critical phase over budget.
const EAGER_SERVICES = new Set([
  "OSConfigurationService",
  "OSElevationService",
  "OSIdentityService",
  "OSProcessService",
  "OSNotificationService",
  // OSUpdateService polls Root1's UpdateEngine and raises the
  // "update available / ready / reverted" notifications. It must run from
  // boot, not lazily on first Settings open, or a staged update is never
  // surfaced to the user.
  "OSUpdateService",
  "OSPrivilegedActionService",
  // Closes hidden web pages before memory runs out. It has no timer until there is one to close.
  "MemoryPressureService",
  "OSSessionService",
  "KeyringService",
  "DesktopAppRegistryService",
  "DesktopSessionService",
  // A scheduled "restart when these finish" survives a restart, and the shutdown
  // delay inhibitor follows registered work from boot.
  "SessionEndService",
  // Keep-awake during remote sessions, the idle timers, lid and power button from boot.
  "PowerService",
  "DesktopWindowService",
  "DesktopShortcutService",
  "AppMageCompositorService",
  "IconService",
  "PtySessionService",
  "WallpaperService",
  "ThemeService",
  "OSDesktopInitService",
  "SystemMetricsService",
  // Opens a USB stick when it is plugged in, also with no window open.
  "RemovableMediaService",
  "NetworkService",
  "PlatformCapabilityService",
  // Feeds the availability resolver the live operational state and raises
  // "availability-changed" when what applies here changes (the network, a profile switch).
  "AvailabilityService",
  "UiControllerService",
  "AudioFocusService",
  "WakeActivationService",
  // Both must exist from boot: AssetEngineService's initialize() subscribes
  // to ExperienceRuntimeService's onEvent() for "asset.requested" -- if
  // either were left lazy, an Experience session created before anything
  // else happened to touch AssetEngineService would have its asset
  // requests silently missed (no subscriber yet).
  "ExperienceRuntimeService",
  "AssetEngineService",
  // MageLink device channels reach the Assistant through a socket this opens at start.
  "RemoteAssistantBridgeService",
]);

// Auto-discovers every service in services/*.js (top-level files only --
// subdirectories like services/media/, services/office/, services/
// remote-session/ hold implementation detail those top-level services
// import themselves, not separate registrable services). A file whose
// default export isn't a class (e.g. portalUrlDefaults.js, a shared
// constants module) is skipped, mirroring AppBuilder framework's
// ServiceManager.loadService() check (`ServiceClass && ServiceClass.name`).
async function discoverServices() {
  const entries = readdirSync(SERVICES_DIR, { withFileTypes: true });
  const discovered = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const serviceName = entry.name.slice(0, -3);
    const modulePath = pathToFileURL(path.join(SERVICES_DIR, entry.name)).href;
    const mod = await import(modulePath);
    const ServiceClass = mod.default;
    if (typeof ServiceClass !== "function" || !ServiceClass.name) continue; // not a class -- skip (e.g. portalUrlDefaults.js)
    discovered.push({ name: serviceName, ServiceClass });
  }
  return discovered;
}

export async function registerAllServices(registry) {
  const discovered = await discoverServices();
  for (const { name, ServiceClass } of discovered) {
    registry.registerService(name, ServiceClass, { eager: EAGER_SERVICES.has(name) });
  }

  const missingEager = [...EAGER_SERVICES].filter(n => !discovered.some(d => d.name === n));
  if (missingEager.length) {
    throw new Error(`EAGER_SERVICES names not found under services/: ${missingEager.join(", ")}`);
  }

  // Register core RPCs
  registry.registerRpc(AuthRpc);
  registry.registerRpc(OSConfigurationRpc);
  registry.registerRpc(OSElevationRpc);
  registry.registerRpc(SystemRpc);
  registry.registerRpc(AgentSystemFactsRpc);
  registry.registerRpc(ThemeRpc);

  // Register plugin RPCs
  registry.registerRpc(OmniSearchRpc);
  registry.registerRpc(DesktopAppRegistryRpc);
  registry.registerRpc(DesktopSessionRpc);
  registry.registerRpc(SessionEndRpc); // Busy work at logout/restart/shutdown
  registry.registerRpc(PowerRpc); // Settings > Power, os-cfg power
  registry.registerRpc(DesktopWindowRpc);
  registry.registerRpc(NotificationRpc);
  registry.registerRpc(UpdateRpc);
  registry.registerRpc(TerminalRpc);
  registry.registerRpc(WallpaperRpc);
  registry.registerRpc(FileManagerRpc);
  registry.registerRpc(ClipboardRpc);
  registry.registerRpc(AppStateRpc);
  registry.registerRpc(LauncherRpc);
  registry.registerRpc(UserExtensionRpc);
  registry.registerRpc(CreationRpc);
  registry.registerRpc(AppStoreRpc); // The AppMageOS store (account, publish, install, reviews, kill list)
  registry.registerRpc(AppMageAccountRpc); // The AppMage Account (OAuth sign-in, join without a key)
  registry.registerRpc(DeviceTrustRpc); // Settings › Paired devices (MageLink devices this machine trusts)
  registry.registerRpc(ConnectedDevicesRpc); // The person's phone for the Assistant: status, send a message, ask a question
  registry.registerRpc(AccountSyncRpc); // Browser sync across the account's computers
  registry.registerRpc(CaptureRpc); // Capture settings, save/convert/trim
  registry.registerRpc(OcrRpc); // On-device text recognition
  registry.registerRpc(LiveCaptionRpc); // Live captions state for the desktop overlay
  registry.registerRpc(WorkflowRpc); // Workflows, their validator, dry run and run history
  registry.registerRpc(MediaPlaybackRpc);
  registry.registerRpc(WeatherRpc);
  registry.registerRpc(TaskRunnerRpc);
  registry.registerRpc(PlatformRpc);
  registry.registerRpc(MachinePolicyRpc);
  registry.registerRpc(RemoteSignRpc); // the sign that a remote session shows this desktop
  registry.registerRpc(AvailabilityRpc); // The one availability resolver (what applies here, and why not)
  registry.registerRpc(HelpRpc); // Help for people: installed guides offline, the online docs address from the portal
  registry.registerRpc(StorageRpc);
  registry.registerRpc(SecurityRpc);
  registry.registerRpc(FirewallRpc);
  registry.registerRpc(DiskRpc);
  registry.registerRpc(RemovableMediaRpc);
  registry.registerRpc(KeyringRpc);
  registry.registerRpc(RecoveryKeyRpc);
  registry.registerRpc(DiskProtectionRpc);
  registry.registerRpc(SubsystemRpc);
  registry.registerRpc(AppCenterRpc);
  registry.registerRpc(UiControllerRpc);
  registry.registerRpc(SupernetRpc);
  registry.registerRpc(MeshRpc);
  registry.registerRpc(AccountRpc);
  registry.registerRpc(MailRpc);
  registry.registerRpc(ContactsRpc);
  registry.registerRpc(ChatRpc);
  registry.registerRpc(VoipRpc);
  registry.registerRpc(AiAgentRpc);
  registry.registerRpc(LocalModelsRpc);
  registry.registerRpc(RealtimeAiRpc);
  registry.registerRpc(VoiceSelectorRpc);
  registry.registerRpc(WakeWordRpc);
  registry.registerRpc(AudioEngineRpc);
  registry.registerRpc(ProjectsRpc);
  registry.registerRpc(FileIndexRpc);
  registry.registerRpc(ThumbnailRpc);
  registry.registerRpc(AutomationRpc);
  registry.registerRpc(ExperienceRuntimeRpc);
  registry.registerRpc(AssetEngineRpc);
  registry.registerRpc(AppPermissionsRpc); // Settings > Apps
  registry.registerRpc(SitePermissionsRpc); // camera, location, ... for pages in app windows
  registry.registerRpc(AppWindowOptionsRpc); // tray icon, close to tray, start at login for web apps
  registry.registerRpc(AppBackendRpc); // Installed apps' sandboxed backends and windowless commands
  registry.registerRpc(CreatorRpc);

  // Register Machines RPCs
  registry.registerRpc(SurfaceHostRpc);
  registerApplicationBackends(registry,APPLICATION_BACKENDS,{appsRoot:path.resolve(SERVICES_DIR,"../../../..")});
}
