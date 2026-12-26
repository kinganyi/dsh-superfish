#!/usr/bin/env node
/** Use two consistent, checkpointed SQLite copies. Never opens the installed profile by default. */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

function standalone(path) {
  const file = realpathSync(path);
  if (!statSync(file).isFile() || ['-wal', '-shm', '-journal'].some(s => existsSync(file + s))) {
    throw Error('Only standalone checkpointed database copies are accepted');
  }
  return file;
}

function audit(memoryFile, controlFile) {
  const memory = standalone(memoryFile);
  const control = standalone(controlFile);
  if (memory === control) throw Error('Expected two different copies');
  const dbs = [];
  function open(file) {
    // Plain readOnly can still create -wal/-shm next to a checkpointed WAL database.
    const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
    dbs.push(db);
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    return db;
  }
  try {
    const activeScopes = new Set();
    for (const row of open(control).prepare('SELECT project_id, key FROM sf_projects').iterate()) {
      activeScopes.add(row.project_id);
      activeScopes.add(row.key);
    }
    const db = open(memory);
    const orphans = [];
    let scanned = 0;
    const rows = db.prepare(`SELECT e.entry_id, e.scope_id, e.created_by_kind, e.created_by_id,
        e.updated_at, e.content_hash, e.status,
        EXISTS(SELECT 1 FROM mem_tombstones t WHERE t.entry_id=e.entry_id) AS has_tombstone
      FROM mem_entries e WHERE e.scope_kind='project' AND e.kind='artifact'
      ORDER BY e.scope_id COLLATE BINARY, e.entry_id COLLATE BINARY`);
    for (const row of rows.iterate()) {
      scanned++;
      if (!activeScopes.has(row.scope_id)) orphans.push({ ...row, has_tombstone: !!row.has_tombstone });
    }
    return { dryRun: true, scanned, count: orphans.length, orphans };
  } finally {
    for (const db of dbs) db.close();
  }
}

try {
  const { values } = parseArgs({ options: { 'memory-db': { type: 'string' }, 'control-db': { type: 'string' } } });
  if (!values['memory-db'] || !values['control-db']) throw Error('Missing database argument');
  process.stdout.write(JSON.stringify(audit(values['memory-db'], values['control-db']), null, 2) + '\n');
} catch {
  console.error('Audit failed. Usage: node scripts/audit-orphan-artifacts.mjs --memory-db <standalone copy> --control-db <standalone copy>');
  process.exitCode = 1;
}
