import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { BUILTIN_APPS } from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { auditAppRpcUsage } from "../../../../../scripts/check-agent-rpc-usage.mjs";
import {CalendarStateStore} from "../src/client/CalendarStateStore.js";
import {calendarComponent,destroyCalendarComponent} from "./helpers/calendar-component-fixture.js";
import { agentSource, agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const calendarUrl = new URL("../src/client/components/OsCalendarApp.js", import.meta.url);
const domainUrl = new URL("../src/client/CalendarModel.js", import.meta.url);
const rpcSourceUrl = new URL("../src/server/rpc/CalendarRpc.js", import.meta.url);

test("Calendar .ics launch uses current typed read/import contracts and reviewed ownership", async () => {
  const [clientSource, domainSource, rpcSource, appsSource, rpcContractSource] = await Promise.all([
    readFile(calendarUrl, "utf8"), readFile(domainUrl, "utf8"), readFile(rpcSourceUrl, "utf8"),
    agentSourceText("apps"), agentSourceText("rpc")
  ]);
  const appId = "org.appmage.Calendar";
  assert.ok(BUILTIN_APPS.some(app => app.id === appId));
  assert.match(rpcSource, /static ownerApps = \["org\.appmage\.Calendar"\]/u);
  assert.match(clientSource, /this\.rpc\("FileManagerRpc\.readFile", \{ filePath \}\)/u);
  // The launch import now runs the shared verified command; the typed RPC call lives in the one domain executor.
  assert.match(clientSource, /this\.store\.execute\("calendar\.ics\.import", \{\s*icsContent: res\.content/u);
  assert.match(clientSource, /calendarId: localCal\.id,\s*acknowledgeRemoteWrite: false/u);
  assert.match(domainSource, /this\.rpc\("CalendarRpc\.importIcs", \{ icsContent, targetCalendarId: target\.calendar\.id \}\)/u);
  assert.doesNotMatch(clientSource, /CalendarRpc\.importIcsStream/u);
  const methods = JSON.parse(rpcContractSource).methods;
  const read = methods.find(item => item.id === "FileManagerRpc.readFile");
  const imported = methods.find(item => item.id === "CalendarRpc.importIcs");
  assert.match(read.schemaExpression, /filePath/u);
  assert.match(imported.schemaExpression, /icsContent/u);
  assert.match(imported.schemaExpression, /targetCalendarId/u);
  assert.deepEqual(imported.ownerApps, [appId]);
  const app = JSON.parse(appsSource).apps.find(item => item.id === appId);
  assert.equal(app.rpc.includes(imported.id), true);
  const usage = await auditAppRpcUsage(app, methods);
  assert.equal(usage.findings.some(finding => finding.startsWith("CalendarRpc.importIcsStream:")), false);
  assert.equal(usage.findings.some(finding => finding.startsWith("CalendarRpc.importIcs:")), false);
});

test("all generated Calendar command schemas match the actual frozen component schemas",async()=> {
  const app=calendarComponent(new CalendarStateStore({rpc:async()=>[]}));
  try {
    const generated=(await agentSource("apps")).apps.find(item=>item.id==='org.appmage.Calendar');
    for(const command of app.commands.describe().commands) {
      const declared=generated.commands.find(item=>item.id===command.id);
      assert.equal(declared.schemaCoverage,"source-derived",command.id);
      assert.deepEqual(declared.inputSchema,JSON.parse(JSON.stringify(command.inputSchema)),command.id);
    }
  } finally {destroyCalendarComponent(app);}
});
