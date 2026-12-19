-- SuperFish Wave2 Y-01 Control DB — high-frequency query indexes (control v17 -> v18).
--
-- Additive only (CREATE INDEX IF NOT EXISTS + ANALYZE); no table rebuild and no data rewrite.
-- Column sets follow audit 07 §1.3 plus the valid 05 §四 suggestions, reconciled with the
-- actual SQL in the stores:
--   * sf_docs:           project/status counters + project/kind/updated listing + knowledge()
--                        (project_id, status, version DESC) for LibraryStore's ORDER BY version.
--   * sf_rooms:          (project_id, status) covers project-scoped room lookups and the
--                        steering-room get-or-create probe (project_id prefix).
--   * sf_attention:      (status, created_at DESC) and (project_id, created_at DESC) cover the
--                        listAttentionItems filters/order; (project_id, status) is the 05 combo.
--   * sf_policies:       (revoked_at, granted_at DESC) per 07; the 05 (revoked_at, effect,
--                        subject_kind) combo; plus an expression index matching the exact
--                        listPolicies() ORDER BY (revoked_at IS NOT NULL), granted_at DESC.
--   * sf_station_tasks:  (created_at DESC, task_id DESC) for listStationTasks ordering;
--                        (project_id, status) for project cleanup/count lookups.
--   * sf_destructive_intents: 07's (phase, recorded_at DESC). The 05 suggestion
--                        (status, expires_at) is not applicable — those columns do not exist;
--                        the actual table uses phase/recorded_at. An unfiltered recorded_at
--                        index is added for the no-phase list call.
--
-- ANALYZE refreshes sqlite_stat1 so the planner actually sees the new indexes on the first boot.

CREATE INDEX IF NOT EXISTS idx_sf_docs_project_status
  ON sf_docs (project_id, status);
CREATE INDEX IF NOT EXISTS idx_sf_docs_project_kind_updated
  ON sf_docs (project_id, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_docs_project_status_version
  ON sf_docs (project_id, status, version DESC);

CREATE INDEX IF NOT EXISTS idx_sf_rooms_project_status
  ON sf_rooms (project_id, status);

CREATE INDEX IF NOT EXISTS idx_sf_attention_status_created
  ON sf_attention (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_attention_project_created
  ON sf_attention (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_attention_project_status
  ON sf_attention (project_id, status);
-- Tie-breakers use monotonic ULIDs instead of `rowid DESC` (unsupported in an index) so the
-- list queries can consume the index order without a temp B-tree.
CREATE INDEX IF NOT EXISTS idx_sf_attention_status_created_id
  ON sf_attention (status, created_at DESC, attention_id DESC);
CREATE INDEX IF NOT EXISTS idx_sf_attention_project_created_id
  ON sf_attention (project_id, created_at DESC, attention_id DESC);

CREATE INDEX IF NOT EXISTS idx_sf_policies_active_granted
  ON sf_policies (revoked_at, granted_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_policies_revoked_effect_subject
  ON sf_policies (revoked_at, effect, subject_kind);
CREATE INDEX IF NOT EXISTS idx_sf_policies_active_order_expr
  ON sf_policies ((revoked_at IS NOT NULL), granted_at DESC);

CREATE INDEX IF NOT EXISTS idx_sf_station_tasks_created_desc
  ON sf_station_tasks (created_at DESC, task_id DESC);
CREATE INDEX IF NOT EXISTS idx_sf_station_tasks_project
  ON sf_station_tasks (project_id, status);

CREATE INDEX IF NOT EXISTS idx_sf_destructive_intents_phase_rec
  ON sf_destructive_intents (phase, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_destructive_intents_recorded
  ON sf_destructive_intents (recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_destructive_intents_phase_rec_id
  ON sf_destructive_intents (phase, recorded_at DESC, intent_id DESC);
CREATE INDEX IF NOT EXISTS idx_sf_destructive_intents_recorded_id
  ON sf_destructive_intents (recorded_at DESC, intent_id DESC);

ANALYZE;
