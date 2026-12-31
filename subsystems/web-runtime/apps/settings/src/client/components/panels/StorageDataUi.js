import { reasonWords, storageProblem } from "./helpers/storageWords.js";

export const storageDataStyles = `
  .sd-page{display:flex;flex-direction:column;gap:18px;max-width:1120px;margin:0 auto;padding-bottom:28px}
  .sd-hero{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:20px;align-items:center;padding:22px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);background:linear-gradient(135deg,var(--os-surface-2,rgba(255,255,255,.07)),var(--os-surface-1,rgba(0,0,0,.08)))}
  .sd-title{margin:0;font-size:var(--os-text-xl,21px);font-weight:750;color:var(--os-text-primary,var(--bs-heading-color))}.sd-subtitle{margin:6px 0 0;max-width:720px;color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-sm);line-height:1.55}
  .sd-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.sd-stat{padding:14px 16px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);background:var(--os-surface-1,rgba(0,0,0,.08))}.sd-stat strong{display:block;font-size:calc(var(--os-text-base) * 1.429)}.sd-stat span{font-size:var(--os-text-xs);color:var(--os-text-secondary,var(--bs-secondary-color))}
  .sd-section{display:flex;flex-direction:column;gap:10px}.sd-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.sd-section-head h3{font-size:calc(var(--os-text-base) * 1.071);margin:0}.sd-list{display:flex;flex-direction:column;gap:10px}
  .sd-card{display:grid;grid-template-columns:minmax(0,1fr) fit-content(45%);gap:14px;padding:16px 18px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-card-radius);background:var(--os-surface-1,rgba(0,0,0,.08));transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.sd-card:hover{border-color:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 45%,var(--os-border-color));transform:translateY(-1px)}
  .sd-card-title{display:flex;align-items:center;gap:9px;font-weight:700;font-size:var(--os-text-base)}.sd-card-meta{margin-top:6px;color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-xs);line-height:1.55}.sd-actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
  .sd-badge{display:inline-flex;align-items:center;gap:5px;border-radius:var(--os-radius-pill);padding:4px 8px;font-size:var(--os-text-2xs);font-weight:700;background:var(--os-surface-3,var(--bs-tertiary-bg))}.sd-good{color:var(--bs-success)}.sd-warn{color:var(--bs-warning)}.sd-bad{color:var(--bs-danger)}
  .sd-empty{padding:34px 20px;text-align:center;border:1px dashed var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);color:var(--os-text-secondary,var(--bs-secondary-color))}.sd-empty i{display:block;font-size:calc(var(--os-text-base) * 2.286);margin-bottom:9px}
  .sd-field{display:grid;gap:6px}.sd-field>span{font-size:var(--os-text-xs);font-weight:650}.sd-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.sd-checks{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px}.sd-check{display:flex;align-items:center;gap:8px;padding:9px 10px;border-radius:var(--os-radius-sm);background:var(--os-surface-2,rgba(255,255,255,.05));font-size:var(--os-text-xs)}
  .sd-scope{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.sd-scope .sd-check{align-items:flex-start;border:1px solid transparent}.sd-scope .sd-check:has(input:checked){border-color:var(--os-accent,var(--bs-primary));background:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 10%,transparent)}.sd-scope span{display:grid;gap:3px}.sd-scope strong{font-size:var(--os-text-xs)}.sd-scope i{color:var(--bs-warning)}
  .os-msd{position:relative;min-width:0}.os-msd-trigger{width:100%;justify-content:flex-start}.os-msd-trigger>span{flex:1;text-align: start}.os-msd-panel{position:absolute;z-index:20;inset:calc(100% + 5px) 0 auto;overflow:hidden;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);background:var(--os-surface-overlay,var(--bs-body-bg));box-shadow:0 16px 40px color-mix(in srgb, var(--os-shadow-color) 34%, transparent);backdrop-filter:var(--os-surface-overlay-blur,blur(18px))}.os-msd-search-wrap{display:flex;align-items:center;gap:7px;padding:8px;border-bottom:1px solid var(--os-border-color,var(--bs-border-color))}.os-msd-search{min-width:0;flex:1;border:0;outline:0;background:transparent;color:inherit}.os-msd-list{display:grid;max-height:210px;overflow:auto;padding:5px}.os-msd-item{display:flex;align-items:center;gap:9px;border:0;border-radius:var(--os-radius-sm);padding:8px;background:transparent;color:inherit;text-align: start}.os-msd-item:hover,.os-msd-item:focus-visible{background:var(--os-surface-2,var(--bs-tertiary-bg));outline:0}.os-msd-item[aria-selected=true] i{color:var(--os-accent,var(--bs-primary))}.os-msd-footer{display:flex;gap:12px;padding:8px 10px;border-top:1px solid var(--os-border-color,var(--bs-border-color))}.os-msd-footer button{border:0;background:transparent;color:var(--os-accent,var(--bs-primary));font-size:var(--os-text-2xs)}.os-msd-empty{margin:0;padding:12px;color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-2xs)}
  .sd-help{font-size:var(--os-text-2xs);line-height:1.45;color:var(--os-text-secondary,var(--bs-secondary-color))}.sd-error{padding:10px 12px;border-radius:var(--os-radius-sm);color:var(--bs-danger);background:color-mix(in srgb,var(--bs-danger) 12%,transparent);font-size:var(--os-text-xs)}
  @media(max-width:700px){.sd-hero,.sd-card{grid-template-columns:1fr}.sd-actions{justify-content:flex-start}.sd-grid,.sd-scope{grid-template-columns:1fr}.sd-hero .settings-btn{width:100%;justify-content:center}}
  @media(prefers-reduced-motion:reduce){.sd-card{transition:none}}
`;

export function formatStorageTime(value,never="Never"){
  if(!value)return never;
  const date=new Date(value);return Number.isNaN(date.getTime())?never:date.toLocaleString();
}

// Root1 (store.py OTHER_OWNER): the record names a storage account of another person.
export const isOtherOwner=record=>record?.reason==="account-other-owner";
/** What a card says about its last result, as safe markup; the known case in words. */
export function storageReason(record,panel){
  if(isOtherOwner(record))return `<strong class="sd-bad" data-testid="storage-other-owner">${panel.esc(panel.t("This can't run: its storage account belongs to another person. Remove it, then create it again with your own account."))}</strong>`;
  // Root1 (worker_handlers.py): restic could not read everything as the person whose files they are.
  if(record?.reason==="backup-complete-unreadable")return `<strong class="sd-bad" data-testid="backup-unreadable">${panel.esc(panel.t("Backed up, but some files could not be read and are not in the backup."))}</strong>`;
  return panel.esc(reasonWords(record?.reason, panel));
}

export function parseIgnoreRules(value){
  return String(value||"").split(/\r?\n/).map(rule=>rule.trim()).filter(Boolean);
}

// The quick "Sync my whole home" path is an ALLOWLIST, not a denylist. A Linux
// home is 95% dotfiles, app config, state, caches and toolchain junk that no
// user wants mirrored to the cloud (and chasing it with excludes is endless).
// So the quick path syncs only the standard content folders; everything else
// is opt-in through Customize -> "Only these folders". Rules are passed as
// literal rclone filter lines (leading "+ " / "- ").
export const defaultHomeSyncRules=[
  // rclone evaluates rules top-to-bottom, first match wins: carve-outs must
  // precede the folder includes, and "- **" closes the allowlist.
  ...[
    "**/node_modules/**","**/__pycache__/**","**/.venv/**","**/target/**",
    "**/.git/**","**/*.tmp","**/*.swp","**/*~","**/.DS_Store",
    "**/*.db-wal","**/*.db-shm","**/*.sock","**/.Trash-*/**",
  ].map(r=>`- ${r}`),
  "+ /Documents/**",
  "+ /Desktop/**",
  "+ /Pictures/**",
  "+ /Music/**",
  "+ /Videos/**",
  "+ /Downloads/**",
  "+ /Templates/**",
  "+ /Public/**",
  "+ /Projects/**",
  "+ /Sync/**",
  "+ /Notes/**",
  "- **",
];

// Regenerable / re-downloadable content skipped by the quick BACKUP path (a
// backup legitimately protects dotfiles and app config, so it stays a
// denylist). Customize -> "Additional exclusions" adds to this; "Only these
// folders" replaces it with an explicit selection. Patterns work in both
// rclone --filter-from and restic --exclude-file.
export const defaultHomeIgnoreRules=[
  // Freedesktop caches, trash, search indexes, transient state
  ".cache/**",
  ".local/state/**",
  ".local/share/Trash/**",
  ".thumbnails/**",
  ".local/share/baloo/**",
  ".local/share/tracker3/**",
  ".local/share/gvfs-metadata/**",
  ".local/share/recently-used.xbel*",
  // Since 0.3 every app's own data is in the home (Mail, Calendar, Contacts,
  // Chat, Projects, Studio, the Assistant's conversations, settings and the
  // keyring), so it is backed up; only its regenerable parts are skipped.
  // ~/.local/state stays out (above): it holds this computer's own session
  // keys and machine credentials, which must never be restored elsewhere.
  // Keep in step with appmage_storage_server/schemas.py HOME_RULES_ADDED.
  ".config/appmage/**/Cache/**",
  ".local/share/appmage/whatsapp/**",
  ".config/desktop-config/agent/turn-trace.jsonl.*",
  ".config/desktop-config/agent/contract-vectors.*",
  // SQLite shared-memory index -- rebuilt on open. The write-ahead log
  // (*-wal) is kept: it holds committed changes not yet in the database.
  "**/*.db-shm",
  // Browser / Electron / Chromium / WebKit regenerable caches
  "**/WebKitCache/**",
  "**/CacheStorage/**",
  "**/Cache/**",
  "**/Code Cache/**",
  "**/GPUCache/**",
  "**/ShaderCache/**",
  "**/DawnCache/**",
  "**/CachedData/**",
  "**/blob_storage/**",
  ".mozilla/firefox/**/cache2/**",
  ".mozilla/firefox/**/startupCache/**",
  // Language / build toolchain caches (re-fetched or rebuilt)
  "**/node_modules/**",
  "**/__pycache__/**",
  "**/.venv/**",
  "**/venv/**",
  "**/.mypy_cache/**",
  "**/.pytest_cache/**",
  "**/.ruff_cache/**",
  "**/target/debug/**",
  ".npm/_cacache/**",
  ".cargo/registry/**",
  ".rustup/toolchains/**",
  ".gradle/caches/**",
  ".m2/repository/**",
  "go/pkg/mod/cache/**",
  // Flatpak / Snap per-app caches
  ".var/app/*/cache/**",
  "snap/*/*/.cache/**",
  // Games and runtimes (large, re-downloadable via their store/client)
  ".local/share/Steam/steamapps/**",
  ".steam/**",
  // Transient / editor scratch / logs
  "**/*.tmp",
  "**/*.temp",
  "**/*.swp",
  "**/*~",
  "**/.DS_Store",
  "**/*.log",
  "**/*.log.*",
  "**/*.sock"
];

/** Opens the form and saves it. Never throws: a failure is told in a dialog. It stays open until the person answers; there is no time limit. */
export async function openStorageDialog({title,description="",body,submitLabel="Save",onSubmit,shell,panel}){
  const tell=error=>window.AppMageDialog?.alert?.(storageProblem(error,panel),{title:panel.t("Not saved"),severity:"error",icon:"error"});
  shell ||= {appClient:window.appClient||window.__AB_SESSION__?.appClient,rpc(method,params){return this.appClient.rpcClient.call(method,params,{});}};
  const opened={},requestId=crypto.randomUUID(),socket=shell.appClient?.rpcClient?.socket||shell.appClient?.socket;
  window.__appmageAcquireModalBlocker?.(panel.t("Waiting for your response…"));
  const result=new Promise(resolve=>{const end=payload=>{socket.off("transient-surface-result",onResult);socket.off("disconnect",onLost);window.__appmageReleaseModalBlocker?.();resolve(payload);};const onResult=event=>{if(event?.requestId===requestId)end(event.action==="confirm"?event.payload:null);};
    // The desktop forgets its open forms when the connection to it is lost.
    const onLost=()=>end(null);socket.on("transient-surface-result",onResult);socket.on("disconnect",onLost);opened.failed=onLost;});
  try{await shell.rpc("DesktopWindowRpc.openTransientSurface",{requestId,component:"resource_picker",lane:"modal",source:{appId:"org.appmage.Settings",windowInstanceId:"singleton-org.appmage.Settings",coordinateSpace:"window"},anchor:{x:0,y:0,width:0,height:0},placement:"center",behavior:{keyboard:"exclusive",dismissOnEscape:true,dismissOnOutsideClick:false,dismissOnFocusLoss:false},props:{kind:"form",title,description,body,submitLabel}});}catch(error){opened.failed();await tell(error);return null;}
  const payload=await result;if(!payload)return null;const values=payload.values||{};const data={get:name=>values[name]};const elements=new Proxy({}, {get(_target,name){const value=values[name];return {value,selectedOptions:Array.isArray(value)?value.map(item=>({value:String(item)})):[]};}});try{await onSubmit(data,{elements});}catch(error){await tell(error);return null;}return payload;
}
