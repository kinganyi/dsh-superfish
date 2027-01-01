# WP10 / Sample 3 schema handoff

> 已提升为正式迁移 `src/storage/migrations/control/0054_v69_one_self_onboarding_tables.sql`（2026-12-25 Gate-Sample 总装，原 `.sql.draft` 已移走）。
`0052-s3-one-self-onboarding.sql.draft` is the formal-migration draft for the new
`sf_os_*`, `sf_ob3_*` and `sf_ingest_*` tables. It is byte-identical to the SQL literal
`SELF_ONBOARDING_SCHEMA_SQL` exported from `src/storage/onboarding-store.ts`, which
`ensureSelfAndOnboardingSchema(db)` also applies with `CREATE TABLE IF NOT EXISTS`.

Apply order: run after control migrations `0001..0051` (`ensureMigrations(db,"control")`),
then call `ensureSelfAndOnboardingSchema(db)` (idempotent) or apply this draft once.
No existing table is altered or referenced; preview-created projects live in the self-managed
`sf_ob3_created_projects` / `sf_ob3_created_worklines` / `sf_ob3_created_session_assignments`
tables and never touch `sf_projects`.
