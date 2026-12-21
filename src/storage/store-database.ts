/**
 * Internal store -> SQLite handle association.
 *
 * A few host-trusted orchestration services must apply writes through several stores in ONE
 * immediate transaction (for example: forget a record, retire the core memories derived from it
 * and stale the thread summary that may repeat it). Stores keep their database handle private;
 * this WeakMap lets such a service ask which stores provably share the same underlying
 * connection without widening any public store API with a writable handle.
 *
 * This is an optimization/coordination hint only: a missing entry means "not provably shared"
 * and callers must fall back to their non-transactional, honestly-reported path.
 */
import type { SqlDatabase } from "./sqlite-engine.ts";

const storeDatabases = new WeakMap<object, SqlDatabase>();

/** Called by a store constructor once its handle is bound. Never exposed as public surface. */
export function registerStoreDatabase(store: object, db: SqlDatabase): void {
  storeDatabases.set(store, db);
}

/** The handle a concrete store instance was constructed with, or undefined for wrappers/fakes. */
export function storeDatabaseOf(store: unknown): SqlDatabase | undefined {
  if ((typeof store !== "object" && typeof store !== "function") || store === null) return undefined;
  return storeDatabases.get(store as object);
}
