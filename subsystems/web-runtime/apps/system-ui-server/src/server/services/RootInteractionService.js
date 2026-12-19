import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile,spawn } from "child_process";
import { promisify } from "util";
import readline from "readline";
const run=promisify(execFile);const ROOTCTL="/usr/lib/appmage/appmage-rootctl";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIONS=new Set(["quarantine","delete","keep-blocked","ignore-once","cancel","confirm","retry","reauthenticate"]);

export default class RootInteractionService extends BaseService{
  async initialize(){
    try {
      this.watcher = spawn(ROOTCTL,["interaction-watch"], { stdio: ["ignore", "pipe", "ignore"] });
      this.watcher.on("error", () => { this.watcher = null; });
      if (this.watcher.stdout) {
        this.lines = readline.createInterface({ input: this.watcher.stdout });
        this.lines.on("line", line => {
          try {
            const requests = JSON.parse(line);
            if (Array.isArray(requests)) this.appServer?.io?.emit("root-interactions-changed", requests);
          } catch {}
        });
      }
      this.watcher.once("exit", () => { this.watcher = null; });
    } catch {
      this.watcher = null;
    }
  }
  async destroy(){
    try { this.lines?.close(); } catch {}
    // See RootJobService.destroy() -- fire-and-forget SIGTERM didn't confirm
    // the python3 watcher exited or escalate, a real contributor to
    // orphaned watchers stalling every logout ~15s (confirmed live
    // 2026-09-02).
    if (this.watcher && this.watcher.exitCode === null && !this.watcher.killed) {
      const proc = this.watcher;
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; resolve(); };
        proc.once("exit", finish);
        try { proc.kill("SIGTERM"); } catch { finish(); return; }
        setTimeout(() => { if (!settled) { try { proc.kill("SIGKILL"); } catch {} finish(); } }, 1500);
      });
    }
    this.watcher = null;
  }
  async read(args){const {stdout}=await run(ROOTCTL,args,{timeout:30_000,maxBuffer:2*1024*1024});return JSON.parse(stdout);}
  list(){return this.read(["interaction-list"]);}
  get(id){if(!UUID.test(id))throw new Error("Invalid interaction identifier");return this.read(["interaction-get",id]);}
  async respond(id,generation,action){
    if(!UUID.test(id)||!Number.isSafeInteger(generation)||generation<1||!ACTIONS.has(action))throw new Error("Invalid interaction response");
    const root=await this.appServer.getService("Root1ClientService");return root.run(["interaction-respond",id,String(generation),action],{timeout:30_000,domain:"Interaction"});
  }
}
