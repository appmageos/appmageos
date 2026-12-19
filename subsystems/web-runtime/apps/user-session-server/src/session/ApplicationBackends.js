import path from "node:path";
import {realpath} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {protocolError} from "../shared/protocol.js";

/** Called only with the protected OS-generated catalog, never request JSON or
 * a user-installed manifest. Proxy backends cannot be imported into this host.
 */
export function registerApplicationBackends(registry, catalog, {appsRoot,
  importer=url=>import(url)} = {}) {
  if (!path.isAbsolute(appsRoot || "")) throw new Error("OS application root required");
  const ids=new Set(), packages=new Set();
  for (const app of catalog) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(app.id || "") || ids.has(app.id)
      || !/^[a-z0-9][a-z0-9-]*$/u.test(app.package || "") || packages.has(app.package)) throw new Error("INVALID_APP_BACKEND_IDENTITY");
    ids.add(app.id); packages.add(app.package);
  }
  for (const app of catalog) {
    if (app.backend.mode === "none") continue;
    if (app.backend.mode !== "session") throw protocolError("UNSUPPORTED_APP_BACKEND","Proxy hosting is not installed; refusing in-process loading");
    const root=path.join(appsRoot,app.package);
    const modules=new Map(), localNames=new Set(app.backendModules.services.map(item=>item.name));
    if (localNames.size !== app.backendModules.services.length) throw new Error("DUPLICATE_APP_SERVICE");
    const shared=new Set(app.backend.sharedServices || []);
    for (const name of shared) if (!registry.hasService(name)) throw new Error(`APP_SHARED_SERVICE_NOT_FOUND: ${name}`);
    for (const definition of [...app.backendModules.services,...app.backendModules.rpcs]) {
      const relative=definition.module;
      if (typeof relative !== "string" || !relative.startsWith("src/server/") || path.posix.normalize(relative) !== relative
        || relative.includes("\\") || relative.includes("\0") || definition.export !== "default"
        || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(definition.className || "")) throw new Error("INVALID_APP_BACKEND_MODULE");
    }
    let facade;
    const appServerFor=server=> {
      if (!facade) {
        facade=Object.create(server);
        Object.defineProperty(facade,"appPackage",{value:Object.freeze({id:app.id,root}),enumerable:true});
        facade.getService=name=> {
          if (localNames.has(name)) return registry.getService(`${app.id}::${name}`);
          if (shared.has(name)) return registry.getService(name);
          throw protocolError("SERVICE_NOT_FOUND",`Service is not a declared dependency of ${app.id}: ${name}`);
        };
      }
      return facade;
    };
    const load=definition=> {
      const relative=definition.module;
      if (typeof relative !== "string" || !relative.startsWith("src/server/") || path.posix.normalize(relative) !== relative
        || relative.includes("\\") || relative.includes("\0")) throw new Error("INVALID_APP_BACKEND_MODULE");
      if (!modules.has(relative)) {
        // Memoized URL, never timestamp/query cache-busting or app-code scanning.
        const pending=(async()=> {
          const canonicalRoot=await realpath(root), file=await realpath(path.join(root,relative));
          if (canonicalRoot !== root || !file.startsWith(`${canonicalRoot}${path.sep}`)) throw protocolError("INVALID_APP_BACKEND_MODULE","Module escaped its protected package");
          const module=await importer(pathToFileURL(file).href);
          const Class=module[definition.export];
          if (typeof Class !== "function" || Class.name !== definition.className) throw protocolError("APP_BACKEND_CLASS_MISMATCH","Backend export does not match the generated descriptor");
          return Class;
        })();
        modules.set(relative,pending);
        pending.catch(()=>{if(modules.get(relative)===pending) modules.delete(relative);});
      }
      return modules.get(relative);
    };
    for (const service of app.backendModules.services) registry.registerLazyService(`${app.id}::${service.name}`,()=>load(service), {
      ownerAppId:app.id,appServerFor,onDemand:app.backend.startPolicy !== "session",
      // Session background work uses the existing deferred desktop-user
      // phase, not pre-socket eager startup (which also runs in the greeter).
      eager:false
    });
    for (const rpc of app.backendModules.rpcs) registry.registerLazyRpc({...rpc,ownerAppId:app.id},()=>load(rpc),appServerFor);
  }
  return registry;
}
