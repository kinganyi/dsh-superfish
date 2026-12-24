# Sample 2 backend — migration handoff (wp8-sample)

> 已提升为正式迁移 `src/storage/migrations/control/0053_v68_sample2_forward_provisioning_tables.sql`（2026-12-25 Gate-Sample 总装，原 `.sql.draft` 已移走）。

- `0001_sample2_tables.sql.draft` — sample-2 persistence DDL (13 tables).
- No formal migration number is claimed: the PM assigns the number later.
- Runtime idempotent helper: `ensureSample2Schema(db)` in `src/storage/placement-store.ts`
  (same DDL, every statement `CREATE TABLE IF NOT EXISTS`).
- Demo seed: `seedSample2Preview(db)` in the same file (idempotent `INSERT OR IGNORE`).
- Apply order in a sandbox: `ensureMigrations(db, 'control')` -> `ensureSample2Schema(db)` ->
  `seedSample2Preview(db)` -> route/service tests.
- The draft never edits `src/storage/migrations/**` and never touches production data.
