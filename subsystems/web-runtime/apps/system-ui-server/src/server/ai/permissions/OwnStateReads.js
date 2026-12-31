// The reads whose answers hold nobody else's text, so that a look at the settings or the windows does not make the next
// read of the person's mail a question. It is a list of exceptions: any other read counts as outside text
// (operationSource in PrivateReads.js), a new method of a service named here too, until it stands here with its
// reason. In doubt it does not belong here. tests/private-reads.test.js holds the list to the catalogue.
//
// What belongs here: settings, states, numbers and names of this computer. What does not: anything a site, a sender,
// another program or somebody in a shared place could have written (messages, documents, logs, lists of devices nearby).

/** service: [why, its methods] */
export const OWN_STATE_READS = Object.freeze({
  AccountRpc: ["which accounts are set up", "checkCliAppStatus checkCliOnboarding checkOAuthFlow getAccount getDefaults getProvider getProviderCatalog getProviders getWhatsAppBridgeStatus listAccounts testConnection"],
  AccountSyncRpc: ["the state of this account's sync", "openSettings status"],
  AgentSystemFactsRpc: ["facts of this computer", "getFacts"],
  AiAgentRpc: ["the Assistant's own settings and state", "getActiveTurnStatus getAddressAs getAgentSettings getAvatarLook getBackgroundModel getContextUsage getGlobalPermissionPolicy getNotifySettings getProviderKeyStatus getReadiness getSystemCapabilities getThreadModelOptions getThreadPermissionPolicy getThreadPermissionState getToolStatus getVoiceCapabilities getWebToolsStatus listBackends listCountdowns listModelChoices listModels listPermissionProfiles listSupportedProviders listTriggers resolveBackend searchOperations"],
  AppCenterRpc: ["where apps go and which are hidden", "listDestinations listHiddenApps"],
  AppMageAccountRpc: ["the person's own account", "accountState devices openAiUsage openPlan status"],
  AppPermissionsRpc: ["what apps may do here", "listApps"],
  AudioEngineRpc: ["sound settings", "getCategoryVolumes getPlaybackState getStatus listEventSounds"],
  AuthRpc: ["who is signed in", "getClientConfig getUserRolePermissions isLoggedIn"],
  AvailabilityRpc: ["what this computer can do now", "check checkMany list"],
  CaptureRpc: ["screenshot settings", "getSettings"],
  ChatRpc: ["the person's own chat accounts, their states and a count of deleted chats", "getSources"],
  ConnectedDevicesRpc: ["the state of the phone connection", "status"],
  DesktopAppRegistryRpc: ["names of apps and folders of this computer", "autocompletePath getRegisteredApps listApps listResidentApps listRunningApps"],
  DesktopSessionRpc: ["the state of the session", "getSessionState"],
  DesktopWindowRpc: ["places of windows by app, never a title (lists with titles: JUDGED_READS)", "checkFrozenWindows getPinnedAppIds getWelcomeTourState getWindowMemory getWindowMode listWindowPlaces showMeHow startWelcomeTour"],
  DiskProtectionRpc: ["the state of the disk protection", "getStatus"],
  DiskRpc: ["disks and how full they are", "getCaches getStorageCategories inventory"],
  FileIndexRpc: ["the state of the file search", "getStatus"],
  FileManagerRpc: ["names of the person's own folders", "getPickerPlaces getSearchStatus getUserDirectories"],
  FirewallRpc: ["firewall settings", "getPolicy getRemoteLogin"],
  HelpRpc: ["the address of our documentation (guides: JUDGED_READS)", "getOnlineDocsUrl"],
  LauncherRpc: ["the person's own pinned apps", "getPinnedApps"],
  LocalModelsRpc: ["which models are installed", "list"],
  MachinePolicyRpc: ["rules set for this computer", "getRestrictions"],
  MailRpc: ["names of the person's own mailboxes", "getInboxes"],
  NotificationRpc: ["whether Do not disturb is on", "getFocus"],
  OSConfigurationRpc: ["the person's own settings", "getAudioState getDesktopStyle getDisplays getFirstBootStatus getGreeterSettings getInputDevicesState getKeyboardState getSettings getSettingsPanels getThemeTokens listSettingsChanges listShortcuts"],
  OSElevationRpc: ["whether an administrator grant is active", "getStatus"],
  OmniSearchRpc: ["which searches there are", "listProviders"],
  PlatformRpc: ["the state of this computer", "getConnectivity getDiskInventory getState refreshConnectivity waitForConnectivity"],
  PowerRpc: ["power settings and the battery", "getState"],
  RealtimeAiRpc: ["whether a voice call is running", "getVoiceSessionStatus"],
  SessionEndRpc: ["what is planned for the end of the session", "claim list"],
  SurfaceHostRpc: ["places of the desktop", "listSlots"],
  SystemRpc: ["hardware, controls and numbers of this computer", "checkConnectivity getAutologinStatus getBluetoothStatus getHardwareInventory getMyAccount getNetworkInterfaces getScanState getScreencastStatus getSystemControls getSystemInfo getSystemMetricsSnapshot getSystemPerformance getTimezone getWifiStatus guessLocation isAppAutostart listFormatLocales listProcesses listStartupApps listTimezones unsubscribeSystemMetrics userRemovalNotes"],
  TerminalRpc: ["Terminal settings", "getSettings listProfiles"],
  ThemeRpc: ["our own and the person's themes", "getReadySurfaces getTheme listThemes listWallpaperSets ping validateTheme"],
  UpdateRpc: ["the state of system updates", "checkNow getHistory getPreferences getStatus"],
  VoiceSelectorRpc: ["which voices there are", "estimateSpeechDuration getVoices"],
  WakeWordRpc: ["wake word settings", "getState getTunables"],
  WallpaperRpc: ["names of wallpapers", "findWallpapers getWallpapers"],
  WeatherRpc: ["numbers and fixed words of the weather service", "current forecast getSource"],
});

/** Our own apps whose state and controls hold only their own words: app: why. */
export const OWN_STATE_APPS = Object.freeze({
  "org.appmage.Calculator": "the person's own numbers",
  "org.appmage.Camera": "the state of the camera",
  "org.appmage.Settings": "the person's own settings",
  "org.appmage.Screenshot": "the state of the screenshot tool",
  "org.appmage.TaskManager": "names and numbers of running programs",
});

/** Commands every app has that only press or move something. */
export const OWN_APP_ACTIONS = Object.freeze({
  "app.menu.invoke": "presses a menu entry and says whether it was done",
  "app.tab.select": "changes the tab and says whether it was done",
  "app.tab.pin.set": "pins a tab and says whether it was done",
  "app.tabs.close-scope": "closes tabs and says which, by their ids",
  "app.tab.new": "opens an empty tab and says whether it was done",
});

const METHODS = new Set(Object.entries(OWN_STATE_READS).flatMap(([service, [, methods]]) => methods.split(" ").map((method) => `rpc:${service}.${method}`)));

/** Whether the answer of this read (its id in the catalogue) holds nobody else's text. */
export function ownStateRead(id) {
  if (METHODS.has(id)) return true;
  const [, app, command] = /^app:([^:]+):(.+)$/u.exec(id) || [];
  return Boolean(app) && (Object.hasOwn(OWN_STATE_APPS, app) || (app.startsWith("org.appmage.") && Object.hasOwn(OWN_APP_ACTIONS, command)));
}
