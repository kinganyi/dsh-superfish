-- SuperFish v2.7 Control DB — scorecard & governance migration (v7 -> v8).
--
-- 1. `sf_function_scope_aliases`: data-driven `scope_id` -> Function resolution.
--
--    Before v2.7 `findLinkedFunction` only matched `slug` / `origin_role_key` / `function_id` by
--    STRICT case-sensitive equality, with no normalisation and no `name` lookup. Any Chinese scope
--    therefore never matched (`fn_role_ai_manju` has `slug='ai-manju'` and `origin_role_key='ai-manju'`,
--    never 'AI漫剧') and fell through to `ORDER BY created_at ASC LIMIT 1`, which silently piled every
--    Chinese-domain calibration case onto the oldest Function. Measured on the production DB before
--    this fix: all 30 `sf_function_cases` hung off `fn_role_ai_manju`, while `mem_admissions` held
--    「AI漫剧」36 / general 5 / 通用经验 3 / 内容运营 2 / AI电商 1 / ai-manju 1 — i.e. 5 unrelated
--    domains were feeding one Function's replay set, and every one of those 36 proposals reported
--    `coldStart=1, replayTotalCases=0` (the 30 cases never participated in a single decision).
--
--    Resolving that mapping as DATA means adding a Function or a domain later is a row, not a code
--    change, and a human can audit/re-point it from the DB.
--
-- 2. Seed ONLY the provable pair.
--
--    Only 「AI漫剧」→ `fn_role_ai_manju` is evidenced (36 proposals + 14 role-scope memories + 30 cases
--    all point at that one pair). `general` / `通用经验` / `内容运营` / `AI电商` have NO confirmed
--    Function, so they are deliberately left unmapped: they resolve to NULL and the caller must
--    handle it explicitly (draft / skip / error). Quietly re-pointing them at some hand-picked bucket
--    would just swap one wrong attribution for another — the pollution would not actually be fixed.
--
-- IDEMPOTENT AND NON-DESTRUCTIVE: `CREATE ... IF NOT EXISTS` + `INSERT OR IGNORE`, a pure additive
-- migration. It does NOT rebuild any table, does NOT mutate existing rows, and does NOT move the
-- 30 historical `sf_function_cases` (re-pointing those needs human judgement about which cases really
-- belong to which domain — that is tracked as a separate manual task, not a migration).
--
-- ⚠️ `sf_meta.schema_edition` is INTENTIONALLY left at `v2.5-unified`: `verify-v23-hardening.mjs`,
--    `verify-v24-steering.mjs` and `verify-phase-c-cognition.mjs` assert that exact string.

CREATE TABLE IF NOT EXISTS sf_function_scope_aliases (
  alias        TEXT NOT NULL,
  function_id  TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  origin       TEXT NOT NULL DEFAULT 'seed' CHECK (origin IN ('seed', 'manual')),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (alias, function_id)
);

CREATE INDEX IF NOT EXISTS idx_sf_fsa_function
  ON sf_function_scope_aliases (function_id);

-- Seed the single provable mapping. The `SELECT ... WHERE` form makes this a no-op (0 rows) when the
-- target Function does not exist yet, so the foreign key can never fail a fresh or partial install.
-- `INSERT OR IGNORE` keeps re-runs idempotent and lets a human delete or re-point the alias later
-- without the migration fighting them back.
INSERT OR IGNORE INTO sf_function_scope_aliases (alias, function_id, origin, created_at)
SELECT 'AI漫剧', f.function_id, 'seed', '2026-12-14T00:00:00.000Z'
  FROM sf_functions f
 WHERE f.slug = 'ai-manju'
 LIMIT 1;
