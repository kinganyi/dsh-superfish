// Scratch-only adapter around the REAL SuperFish capability registry, SQLite stores and Gateway.
// No production database is opened here: callers pass a fresh path under this spike's runtime dir.
import { createHash } from 'node:crypto';
import { openSqlite } from '../../src/storage/sqlite-engine.ts';
import { ensureMigrations, verifyMigrations } from '../../src/storage/migrator.ts';
import { CompanionCapabilityRegistryStore } from '../../src/storage/companion-capability-registry-store.ts';
import { CompanionCapabilityInvocationStore } from '../../src/storage/companion-capability-invocation-store.ts';
import { CompanionCapabilityGateway } from '../../src/app/companion-capability-gateway.ts';
import {
  readCompanionBuiltinSystemStatus,
  registerCompanionBuiltinCapabilities,
} from '../../src/app/companion-capability-builtin.ts';

export const P31_OWNER_ID = 'p31-scratch-owner';
export const P31_SCOPE = 'global:read';

export function sha256Hex32(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Open a fresh temp control DB, migrate it to the repository's current control head through the
 * real migrator, register the built-in manifest through the real registry store, then wire the
 * real Gateway. The handler wraps the real pure reader with a call counter (spy only).
 */
export function createGatewayEnvironment({ dbPath, ownerId = P31_OWNER_ID, extraHandlers = {} }) {
  const db = openSqlite(dbPath);
  let closed = false;
  const migrations = ensureMigrations(db, 'control');
  const health = verifyMigrations(db, 'control');
  const registryStore = new CompanionCapabilityRegistryStore(db, { ownerId });
  const registered = registerCompanionBuiltinCapabilities(registryStore);
  if (!registered.ok) throw new Error(`register builtin failed: ${registered.code}: ${registered.message}`);
  const builtin = registered.data;
  const invocationsStore = new CompanionCapabilityInvocationStore(db, { ownerId });

  const counts = Object.create(null);
  function countedHandler(key, implementation) {
    return async () => {
      counts[key] = (counts[key] ?? 0) + 1;
      return await implementation();
    };
  }
  const handlers = {
    [builtin.stableKey]: countedHandler('system_status', () => readCompanionBuiltinSystemStatus()),
    ...extraHandlers,
  };
  const gateway = new CompanionCapabilityGateway({
    registryStore,
    invocationsStore,
    handlers,
    now: () => new Date().toISOString(),
    monotonicNowMs: () => Date.now(),
  });

  function configureBuiltin(overrides = {}) {
    const result = registryStore.configureCapabilityOwner({
      capabilityId: builtin.id,
      enabled: true,
      allowAuto: false,
      allowedScopes: [P31_SCOPE],
      now: new Date().toISOString(),
      ...overrides,
    });
    if (!result.ok) throw new Error(`configure builtin failed: ${result.code}: ${result.message}`);
    return result.data;
  }

  function registerScratchManifest(input) {
    const result = registryStore.registerCapability(input);
    if (!result.ok) throw new Error(`register scratch manifest failed: ${result.code}: ${result.message}`);
    return result.data;
  }

  function configureCapability(capabilityId, overrides = {}) {
    const result = registryStore.configureCapabilityOwner({
      capabilityId,
      enabled: true,
      allowAuto: false,
      allowedScopes: [P31_SCOPE],
      now: new Date().toISOString(),
      ...overrides,
    });
    if (!result.ok) throw new Error(`configure scratch capability failed: ${result.code}: ${result.message}`);
    return result.data;
  }

  function auditRows(capabilityId = builtin.id) {
    return invocationsStore.listInvocations({ capabilityId, limit: 500 })
      .slice()
      .reverse()
      .map((row) => ({
        seq: row.seq,
        outcome: row.outcome,
        reasonCode: row.reasonCode,
        attemptId: row.attemptId,
        configVersion: row.configVersion,
        resultBytes: row.resultBytes,
        hasResultDigest: row.resultDigest !== null,
      }));
  }

  function auditRawJsonForLeakScan() {
    return JSON.stringify(invocationsStore.listInvocations({ limit: 500 }));
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  return {
    db,
    dbPath,
    ownerId,
    migrations,
    migrationHealth: health,
    registryStore,
    invocationsStore,
    gateway,
    builtin,
    counts,
    handlers,
    configureBuiltin,
    configureCapability,
    registerScratchManifest,
    auditRows,
    auditRawJsonForLeakScan,
    close,
  };
}
