import { parentPort, workerData } from "node:worker_threads";

const { openSqlite } = await import("../../src/storage/sqlite-engine.ts");
const { CompanionAttemptStore } = await import("../../src/storage/companion-attempt-store.ts");

const { dbPath, ownerId, input, start } = workerData;
const db = openSqlite(dbPath);
try {
  const store = new CompanionAttemptStore(db, { ownerId });
  parentPort.postMessage({ type: "ready" });
  Atomics.wait(new Int32Array(start), 0, 0);
  const result = store.begin(input);
  const row = db.prepare("SELECT COUNT(*) AS n FROM sf_companion_attempts").get();
  parentPort.postMessage({
    type: "done",
    ok: result.ok,
    created: result.ok ? result.data.created : false,
    id: result.ok ? result.data.attempt.id : null,
    code: result.ok ? null : result.code,
    count: Number(row?.n ?? 0),
  });
} catch (error) {
  parentPort.postMessage({
    type: "done",
    ok: false,
    created: false,
    id: null,
    code: "WORKER_ERROR",
    count: -1,
    message: error instanceof Error ? error.message : String(error),
  });
} finally {
  db.close();
}
