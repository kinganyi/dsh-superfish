import { BackupRestoreService, type BackupRestoreServiceOptions } from "../../storage/backup-restore-service.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { BackupOrchestrator } from "./backup-orchestrator.ts";

export { BackupOrchestrator, collectBackupFiles, discoverBackupSources } from "./backup-orchestrator.ts";
export { RestoreVerification, replayMigrations } from "./restore-verification.ts";
export { BackupRestoreService };

/** Narrow structural port for engine integration; never opens a second live storage instance. */
export function createBackupOrchestrator(storage: { readonly dataDir: string; readonly controlDb: SqlDatabase },
  options: Omit<BackupRestoreServiceOptions, "db" | "dataDir"> = {}): BackupOrchestrator {
  return new BackupOrchestrator(new BackupRestoreService({ ...options, dataDir: storage.dataDir, db: storage.controlDb }), storage.dataDir);
}
