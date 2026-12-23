import { parentPort, workerData } from "node:worker_threads";

const { openSqlite } = await import("../../src/storage/sqlite-engine.ts");
const { CompanionCoreMemoryStore } = await import("../../src/storage/companion-core-memory-store.ts");

const { dbPath, ownerId, companionId, action, start, newId } = workerData;
const db = openSqlite(dbPath, { busyTimeoutMs: 5000 });
try {
  const store = new CompanionCoreMemoryStore(db, {
    ownerId,
    companionId,
    newId: () => newId,
  });
  parentPort.postMessage({ type: "ready" });
  Atomics.wait(new Int32Array(start), 0, 0);
  let result;
  if (action.type === "createOwnerEntry") {
    result = store.createOwnerEntry(action.input);
  } else if (action.type === "approveProposal") {
    result = store.approveProposal(action.id, action.options);
  } else if (action.type === "retireOwnerEntry") {
    result = store.retireOwnerEntry(action.id, action.options);
  } else {
    throw new Error(`unknown race action: ${String(action.type)}`);
  }
  parentPort.postMessage({
    type: "done",
    ok: result.ok,
    code: result.ok ? null : result.code,
    id: result.ok ? result.data.id : null,
    status: result.ok ? result.data.status : null,
    version: result.ok ? result.data.version : null,
    message: result.ok ? null : result.message,
  });
} catch (error) {
  parentPort.postMessage({
    type: "done",
    ok: false,
    code: "WORKER_ERROR",
    id: null,
    status: null,
    version: null,
    message: error instanceof Error ? error.message : String(error),
  });
} finally {
  db.close();
}
