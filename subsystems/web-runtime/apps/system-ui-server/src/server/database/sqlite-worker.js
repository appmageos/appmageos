import { parentPort, workerData } from "worker_threads";

let db;
const isBun = typeof Bun !== "undefined" || Boolean(globalThis.Bun);
const statements = new Map();
const statement = sql => {
  if (!statements.has(sql)) statements.set(sql, isBun ? db.query(sql) : db.prepare(sql));
  return statements.get(sql);
};
const invoke = (stmt, method, params) => Array.isArray(params) ? stmt[method](...params) : (params !== undefined ? stmt[method](params) : stmt[method]());

parentPort.on("message", async ({ id, type, sql, params }) => {
  try {
    let result;
    if (type === "init") {
      statements.clear();
      if (isBun) {
        const { Database } = await import("bun:sqlite");
        db = new Database(workerData.dbPath, { create: true });
      } else {
        const { DatabaseSync } = await import("node:sqlite");
        db = new DatabaseSync(workerData.dbPath);
      }
      db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
      result = true;
    } else if (type === "exec") result = db.exec(sql);
    else if (type === "all") result = invoke(statement(sql), "all", params);
    else if (type === "get") result = invoke(statement(sql), "get", params);
    else if (type === "run") result = invoke(statement(sql), "run", params);
    else if (type === "batch") {
      db.exec("BEGIN TRANSACTION;");
      try {
        result = params.map(op => op.type === "exec" ? db.exec(op.sql) : invoke(statement(op.sql), "run", op.params));
        db.exec("COMMIT;");
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }
    } else if (type === "close") {
      statements.clear();
      db?.close?.();
      db = null;
      result = true;
    }
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
