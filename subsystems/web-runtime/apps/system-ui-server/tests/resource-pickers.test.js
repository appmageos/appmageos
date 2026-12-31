import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { APPLICATION_PACKAGES } from "../src/client/core/application-packages.generated.js";
import { parse } from "@babel/parser";

const root=path.resolve(import.meta.dirname,"../../../../..");
const read=relative=>fs.readFileSync(path.join(root,relative),"utf8");
const readComponent=name=>{
  const entry=APPLICATION_PACKAGES.flatMap(item=>item.entrypoints).find(item=>item.component===name);
  return read(entry?.componentSource || `subsystems/web-runtime/apps/system-ui-server/src/client/components/${name}.js`);
};

function directDialogCalls(source) {
  const found=[];
  const visit=node=>{
    if(!node || typeof node!=="object") return;
    if(["CallExpression","OptionalCallExpression"].includes(node.type)
      && node.callee?.type==="Identifier" && ["alert","confirm","prompt"].includes(node.callee.name)) found.push(node.callee.name);
    for(const value of Object.values(node)) {
      if(Array.isArray(value)) value.forEach(visit);
      else if(value && typeof value==="object") visit(value);
    }
  };
  visit(parse(source,{sourceType:"module"}));
  return found;
}

test("dialog guard distinguishes prose/member calls from actual direct browser calls",()=>{
  assert.deepEqual(directDialogCalls('/* confirm (requires approval) */ const label="prompt()"; dialog.confirm();'),[]);
  assert.deepEqual(directDialogCalls('confirm("owned"); prompt?.("owned"); alert("owned");'),["confirm","prompt","alert"]);
});

test("resource pickers use the typed modal transient surface",()=>{
  const rpc=read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/DesktopWindowRpc.js");
  const service=read("subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopWindowService.js");
  const host=read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  const picker=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/OsResourcePicker.js");
  const dialogHost=read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsDialogOverlay.js");
  const desktop=read("subsystems/web-runtime/apps/desktop-shell/src/client/components/desktop/OsDesktopRoot.js");
  const nativeDesktop=read("subsystems/web-runtime/shell/src/desktop.rs");
  assert.match(rpc,/resource_picker/);assert.match(service,/resource_picker/);assert.match(host,/OsResourcePicker/);
  assert.match(picker,/kind==="file"/);assert.match(picker,/kind==="schedule"/);assert.match(picker,/kind==="paths"/);
  assert.match(picker,/triggerTransientAction/);
  assert.match(desktop,/id: "system_overlay"[\s\S]*layer: "overlay"/);
  assert.match(host,/dismissOnOutsideClick === false/);
  assert.match(host,/dismissOnFocusLoss === false/);
  assert.match(nativeDesktop,/win\.set_default_width\(w\)/);
  assert.match(nativeDesktop,/win\.set_default_height\(h\)/);
});

// Reads and parses every client source: longer than the usual five seconds on a busy machine.
test("ordinary dialogs share the dialog layer while secret prompts remain native",{timeout:60_000},()=>{
  const dialog=read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsUnifiedDialog.js");
  const host=read("subsystems/web-runtime/apps/desktop-shell/src/client/components/overlays/OsSystemOverlay.js");
  const bridge=read("subsystems/web-runtime/shell/src/bridge.rs");
  assert.match(host,/OsUnifiedDialog/);assert.match(dialog,/setAttribute\("role",role\)/);
  assert.match(dialog,/type==="type-to-confirm"/);assert.match(dialog,/trapFocus/);assert.match(dialog,/@media\(forced-colors:active\)/);
  assert.match(bridge,/component: \"dialog\"/);
  assert.match(bridge,/const sensitive = enriched\.password === true/);
  assert.match(bridge,/Layer::Overlay/);
  assert.match(bridge,/cannot be automated/);
  assert.match(bridge,/__appmageAcquireModalBlocker/);
  assert.match(bridge,/__appmageReleaseModalBlocker/);
  assert.match(bridge,/appmage-modal-source-blocker/);
  const components=path.join(root,"subsystems/web-runtime/apps/system-ui-server/src/client/components");
  const sources=[];const walk=directory=>{for(const entry of fs.readdirSync(directory,{withFileTypes:true})){const target=path.join(directory,entry.name);if(entry.isDirectory()&&entry.name!=="vendor")walk(target);else if(entry.isFile()&&entry.name.endsWith(".js"))sources.push({path:target,source:fs.readFileSync(target,"utf8")});}};
  const directories=new Set([components,...APPLICATION_PACKAGES.flatMap(item=>item.entrypoints).map(item=>path.dirname(path.join(root,item.componentSource)))]);
  for(const directory of directories) walk(directory);
  assert.deepEqual(sources.flatMap(item=>directDialogCalls(item.source).map(call=>({path:item.path,call}))),[]);
  assert.match(dialog,/type==="type-to-confirm"/);assert.match(dialog,/Array\.isArray\(p\.actions\)/);
});

test("all app-shell open and save dialogs share the reusable picker",()=>{
  const shell=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/app-shell/OsAppShellBase.js");
  const start=shell.lastIndexOf("showFileSelectorDialog(mode");const method=shell.slice(start,shell.indexOf("_showUnsavedDialog",start));
  assert.match(method,/component:"resource_picker"/);
  assert.doesNotMatch(method,/document\.createElement\("div"\)/);
  assert.match(shell,/multiSelect:Boolean\(this\.config\.multiSelectOpen\)/);
  assert.match(shell,/this\.config\.multiSelectOpen \? \(result\.payload\?\.paths\|\|\[\]\) : \(result\.payload\?\.path\|\|null\)/);
  assert.match(shell,/filterGroups:this\.config\.fileFilters/);
  assert.match(shell,/allowAllFiles:this\.config\.allowAllFiles!==false/);
});

test("file selector implements multi-selection and glob filters",()=>{
  const chooser=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/file-manager/FileSelectorDialog.js");
  const rpc=read("subsystems/web-runtime/apps/system-ui-server/src/server/rpc/FileManagerRpc.js");
  assert.match(chooser,/selectedItems = new Map/);
  assert.match(chooser,/candidates=items\.map/);
  assert.match(chooser,/replace\(\/\\\*\\\*\/g/);
  assert.match(chooser,/filterGroups/);
  assert.match(chooser,/File type:/);
  assert.match(chooser,/allowAllFiles/);
  assert.match(chooser,/FileManagerRpc\.getPickerPlaces/);
  assert.match(chooser,/FileManagerRpc\.validatePickerSelection/);
  assert.match(chooser,/this\.nameInput\.readOnly = this\.mode !== "save-file"/);
  assert.match(chooser,/this\.selectedItem\?\.isDir \? this\.selectedItem\.path : this\.currentPath/);
  assert.match(chooser,/Cloud Drives/);assert.match(chooser,/Mounted Drives/);
  assert.match(rpc,/mountPaths\?\.\[String\(user\.uid\)\]/);
  assert.match(rpc,/await isReadableSafe/);
  assert.match(rpc,/async validatePickerSelection/);
  assert.match(rpc,/Only folders can be selected here/);
  assert.match(rpc,/await realpath/);
  for(const app of ["OsPhotosApp.js","OsTextEditorApp.js","OsDrawApp.js","OsOfficeApp.js"]){
    const entry=APPLICATION_PACKAGES.flatMap(item=>item.entrypoints).find(item=>`${item.component}.js`===app);
    const source=read(entry?.componentSource || `subsystems/web-runtime/apps/system-ui-server/src/client/components/${app}`);
    assert.match(source,/fileFilters/);
    assert.match(source,/allowAllFiles/);
  }
});

test("storage editors upgrade native multi-select, folder patterns, and schedules",()=>{
  const ui=read("subsystems/web-runtime/apps/settings/src/client/components/panels/StorageDataUi.js");
  const picker=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/OsResourcePicker.js");
  const multi=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/OsMultiSelectDropdown.js");
  assert.match(ui,/props:\{kind:"form"/);assert.doesNotMatch(ui,/showModal\(\)/);
  assert.match(picker,/select\[multiple\]/);assert.match(picker,/new OsMultiSelectDropdown/);
  assert.match(multi,/AppBuilder's MultiSelectDropdown/);assert.match(multi,/aria-multiselectable="true"/);
  assert.match(multi,/option\.selected = this\.selected\.has/);assert.match(multi,/new Event\("change"/);
  assert.match(picker,/homeFolders/);assert.match(picker,/renderEmbeddedPaths/);assert.match(picker,/renderEmbeddedSchedule/);
  const users=read("subsystems/web-runtime/apps/system-ui-server/src/server/services/OSConfigurationService.js");
  assert.match(users,/homeState:\s*user\.state/);assert.match(users,/browseAvailable:\s*user\.state\s*===\s*"active"/);
});

test("dialog titles and administrator elevation use the shared single-flight contract",()=>{
  const base=read("subsystems/web-runtime/apps/system-ui-server/src/client/components/DesktopComponentBase.js");
  const settings=read("subsystems/web-runtime/apps/settings/src/client/components/OsSettingsShell.js");
  const appCenter=readComponent("OsAppCenterApp");
  assert.match(base,/const elevationFlights = new Map/);
  assert.match(base,/active\?\.requestKey === requestKey/);
  assert.match(base,/if \(active\)[\s\S]+return this\.requestElevationForApp\(app, scopes, options\)/);
  assert.match(base,/Preparing administrator authorization/);
  assert.match(base,/validate: password => this\.rpc\("OSElevationRpc\.requestElevation"/);
  assert.match(base,/title:options\.title \|\| fallbackTitle/);
  assert.match(settings,/requestElevationForApp/);assert.match(appCenter,/requestElevationForApp/);
});

test("the picker brings the look of its own buttons: Settings' styles are not in the window it opens in",()=>{
  const css=readComponent("OsResourcePicker").match(/static styles = `([\s\S]*?)`;/u)[1];
  for(const part of [".orp .settings-btn{",".orp .settings-btn:hover",".orp .settings-btn:active",".orp .settings-btn.settings-btn-primary{"]) assert.ok(css.includes(part),part);
  // "border: 1px solid" without a color takes the color of the text: a white line in the dark theme.
  for(const [line] of css.matchAll(/border[a-z-]*:\s*1px solid(?=[;}])/gu)) assert.fail(`no color: ${line}`);
});
