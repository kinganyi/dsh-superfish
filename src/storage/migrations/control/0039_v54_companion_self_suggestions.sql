-- SuperFish control v38 -> v39 — Companion self-revision suggestions (owner-manual, pending only).
--
-- Additive only. No existing table, row, migration ledger entry or self-revision state machine is
-- touched. A self suggestion is an untrusted, host-generated proposal extracted from ONE active
-- thread summary plus the current self content. It lives in its own side table: it is never a
-- revision, never context, never recall and never a permission surface. Only an explicit owner
-- review can accept a pending row into an INERT owner draft (sf_companion_self_revisions,
-- status 'draft') created in the same transaction. Accept never activates anything.
--
-- Lifecycle:
--   * rows are born `pending` only; all reviewed_* fields are NULL;
--   * `pending` -> `accepted` | `dismissed` | `invalid` is the only transition;
--   * `accepted` requires accepted_revision_id (owner draft id) and reviewed_at;
--   * `dismissed`/`invalid` are terminal; terminal rows are immutable (no revival);
--   * direct DELETE is rejected; deleting the owning thread cascades suggestions away;
--   * a partial unique index blocks the same (companion, dedupe_key) while pending/accepted/
--     dismissed; invalid rows are excluded so a new summary may re-propose the same content.
--
-- INSERT guard: the source summary must exist with the same thread_id / version and be an
-- `active` row whose owner_id is the singleton identity's owner. "Current usability" (message
-- advance, forgotten source) is checked by the service and again by read/review reconciliation
-- via getActive(); a suggestion that goes stale is marked invalid (`invalid_reason`).

CREATE TABLE sf_companion_self_suggestions (
  id                        TEXT PRIMARY KEY
                              CHECK (typeof(id) = 'text' AND length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  companion_id              TEXT NOT NULL
                              REFERENCES sf_companion_identity(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  source_thread_id          TEXT NOT NULL
                              REFERENCES sf_companion_threads(id) ON DELETE CASCADE,
  source_summary_id         TEXT NOT NULL
                              REFERENCES sf_companion_thread_summaries(id) ON DELETE CASCADE,
  source_summary_version    INTEGER NOT NULL
                              CHECK (typeof(source_summary_version) = 'integer' AND source_summary_version >= 1),
  base_active_revision_id   TEXT
                              REFERENCES sf_companion_self_revisions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  base_active_revision_version INTEGER
                              CHECK (base_active_revision_version IS NULL OR
                                (typeof(base_active_revision_version) = 'integer' AND base_active_revision_version >= 1)),
  expression                TEXT NOT NULL
                              CHECK (typeof(expression) = 'text' AND length(trim(expression)) BETWEEN 1 AND 1000
                                AND expression = trim(expression)),
  personality               TEXT NOT NULL
                              CHECK (typeof(personality) = 'text' AND length(trim(personality)) BETWEEN 1 AND 1000
                                AND personality = trim(personality)),
  work_principles           TEXT NOT NULL
                              CHECK (typeof(work_principles) = 'text' AND length(trim(work_principles)) BETWEEN 1 AND 2000
                                AND work_principles = trim(work_principles)),
  relationship_boundaries   TEXT NOT NULL
                              CHECK (typeof(relationship_boundaries) = 'text' AND length(trim(relationship_boundaries)) BETWEEN 1 AND 1000
                                AND relationship_boundaries = trim(relationship_boundaries)),
  reason                    TEXT NOT NULL
                              CHECK (typeof(reason) = 'text' AND length(trim(reason)) BETWEEN 1 AND 200
                                AND reason = trim(reason)),
  dedupe_key                TEXT NOT NULL
                              CHECK (typeof(dedupe_key) = 'text' AND length(dedupe_key) = 64
                                AND dedupe_key NOT GLOB '*[^0-9a-f]*'),
  proposed_at               TEXT NOT NULL
                              CHECK (length(proposed_at) = 24
                                AND proposed_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(proposed_at) IS NOT NULL),
  review_status             TEXT NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','accepted','dismissed','invalid')),
  reviewed_at               TEXT
                              CHECK (reviewed_at IS NULL OR (length(reviewed_at) = 24
                                AND reviewed_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(reviewed_at) IS NOT NULL)),
  accepted_revision_id      TEXT
                              REFERENCES sf_companion_self_revisions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  invalid_reason            TEXT
                              CHECK (invalid_reason IS NULL OR invalid_reason IN
                                ('source_summary_superseded','source_summary_stale',
                                 'source_summary_forgotten','source_summary_missing','active_self_changed')),
  CHECK (length(expression) + length(personality) + length(work_principles) + length(relationship_boundaries) <= 4000),
  CHECK ((base_active_revision_id IS NULL AND base_active_revision_version IS NULL)
      OR (base_active_revision_id IS NOT NULL AND base_active_revision_version IS NOT NULL)),
  CHECK (
    (review_status = 'pending' AND reviewed_at IS NULL
      AND accepted_revision_id IS NULL AND invalid_reason IS NULL)
    OR (review_status = 'accepted' AND reviewed_at IS NOT NULL
      AND accepted_revision_id IS NOT NULL AND invalid_reason IS NULL)
    OR (review_status = 'dismissed' AND reviewed_at IS NOT NULL
      AND accepted_revision_id IS NULL AND invalid_reason IS NULL)
    OR (review_status = 'invalid' AND reviewed_at IS NOT NULL
      AND accepted_revision_id IS NULL AND invalid_reason IS NOT NULL)
  )
);

CREATE INDEX idx_sf_companion_self_suggestions_pending
  ON sf_companion_self_suggestions(review_status, proposed_at DESC, id);
CREATE INDEX idx_sf_companion_self_suggestions_thread
  ON sf_companion_self_suggestions(source_thread_id, review_status, proposed_at DESC);
CREATE UNIQUE INDEX uq_sf_companion_self_suggestions_dedupe
  ON sf_companion_self_suggestions(companion_id, dedupe_key)
  WHERE review_status IN ('pending','accepted','dismissed');

-- All five text columns are single-line: C0/C1 controls (including newline/tab), bidi overrides
-- or isolates, zero-width/BOM characters and line/paragraph separators are rejected.
CREATE TRIGGER trg_sf_companion_self_suggestions_content_guard
BEFORE INSERT ON sf_companion_self_suggestions
WHEN NOT (
      instr(NEW.expression, char(0)) = 0
      AND instr(NEW.expression, char(1)) = 0
      AND instr(NEW.expression, char(2)) = 0
      AND instr(NEW.expression, char(3)) = 0
      AND instr(NEW.expression, char(4)) = 0
      AND instr(NEW.expression, char(5)) = 0
      AND instr(NEW.expression, char(6)) = 0
      AND instr(NEW.expression, char(7)) = 0
      AND instr(NEW.expression, char(8)) = 0
      AND instr(NEW.expression, char(9)) = 0
      AND instr(NEW.expression, char(10)) = 0
      AND instr(NEW.expression, char(11)) = 0
      AND instr(NEW.expression, char(12)) = 0
      AND instr(NEW.expression, char(13)) = 0
      AND instr(NEW.expression, char(14)) = 0
      AND instr(NEW.expression, char(15)) = 0
      AND instr(NEW.expression, char(16)) = 0
      AND instr(NEW.expression, char(17)) = 0
      AND instr(NEW.expression, char(18)) = 0
      AND instr(NEW.expression, char(19)) = 0
      AND instr(NEW.expression, char(20)) = 0
      AND instr(NEW.expression, char(21)) = 0
      AND instr(NEW.expression, char(22)) = 0
      AND instr(NEW.expression, char(23)) = 0
      AND instr(NEW.expression, char(24)) = 0
      AND instr(NEW.expression, char(25)) = 0
      AND instr(NEW.expression, char(26)) = 0
      AND instr(NEW.expression, char(27)) = 0
      AND instr(NEW.expression, char(28)) = 0
      AND instr(NEW.expression, char(29)) = 0
      AND instr(NEW.expression, char(30)) = 0
      AND instr(NEW.expression, char(31)) = 0
      AND instr(NEW.expression, char(127)) = 0
      AND instr(NEW.expression, char(128)) = 0
      AND instr(NEW.expression, char(129)) = 0
      AND instr(NEW.expression, char(130)) = 0
      AND instr(NEW.expression, char(131)) = 0
      AND instr(NEW.expression, char(132)) = 0
      AND instr(NEW.expression, char(133)) = 0
      AND instr(NEW.expression, char(134)) = 0
      AND instr(NEW.expression, char(135)) = 0
      AND instr(NEW.expression, char(136)) = 0
      AND instr(NEW.expression, char(137)) = 0
      AND instr(NEW.expression, char(138)) = 0
      AND instr(NEW.expression, char(139)) = 0
      AND instr(NEW.expression, char(140)) = 0
      AND instr(NEW.expression, char(141)) = 0
      AND instr(NEW.expression, char(142)) = 0
      AND instr(NEW.expression, char(143)) = 0
      AND instr(NEW.expression, char(144)) = 0
      AND instr(NEW.expression, char(145)) = 0
      AND instr(NEW.expression, char(146)) = 0
      AND instr(NEW.expression, char(147)) = 0
      AND instr(NEW.expression, char(148)) = 0
      AND instr(NEW.expression, char(149)) = 0
      AND instr(NEW.expression, char(150)) = 0
      AND instr(NEW.expression, char(151)) = 0
      AND instr(NEW.expression, char(152)) = 0
      AND instr(NEW.expression, char(153)) = 0
      AND instr(NEW.expression, char(154)) = 0
      AND instr(NEW.expression, char(155)) = 0
      AND instr(NEW.expression, char(156)) = 0
      AND instr(NEW.expression, char(157)) = 0
      AND instr(NEW.expression, char(158)) = 0
      AND instr(NEW.expression, char(159)) = 0
      AND instr(NEW.expression, char(1564)) = 0
      AND instr(NEW.expression, char(8203)) = 0
      AND instr(NEW.expression, char(8204)) = 0
      AND instr(NEW.expression, char(8205)) = 0
      AND instr(NEW.expression, char(8206)) = 0
      AND instr(NEW.expression, char(8207)) = 0
      AND instr(NEW.expression, char(8232)) = 0
      AND instr(NEW.expression, char(8233)) = 0
      AND instr(NEW.expression, char(8234)) = 0
      AND instr(NEW.expression, char(8235)) = 0
      AND instr(NEW.expression, char(8236)) = 0
      AND instr(NEW.expression, char(8237)) = 0
      AND instr(NEW.expression, char(8238)) = 0
      AND instr(NEW.expression, char(8288)) = 0
      AND instr(NEW.expression, char(8294)) = 0
      AND instr(NEW.expression, char(8295)) = 0
      AND instr(NEW.expression, char(8296)) = 0
      AND instr(NEW.expression, char(8297)) = 0
      AND instr(NEW.expression, char(65279)) = 0
      AND instr(NEW.personality, char(0)) = 0
      AND instr(NEW.personality, char(1)) = 0
      AND instr(NEW.personality, char(2)) = 0
      AND instr(NEW.personality, char(3)) = 0
      AND instr(NEW.personality, char(4)) = 0
      AND instr(NEW.personality, char(5)) = 0
      AND instr(NEW.personality, char(6)) = 0
      AND instr(NEW.personality, char(7)) = 0
      AND instr(NEW.personality, char(8)) = 0
      AND instr(NEW.personality, char(9)) = 0
      AND instr(NEW.personality, char(10)) = 0
      AND instr(NEW.personality, char(11)) = 0
      AND instr(NEW.personality, char(12)) = 0
      AND instr(NEW.personality, char(13)) = 0
      AND instr(NEW.personality, char(14)) = 0
      AND instr(NEW.personality, char(15)) = 0
      AND instr(NEW.personality, char(16)) = 0
      AND instr(NEW.personality, char(17)) = 0
      AND instr(NEW.personality, char(18)) = 0
      AND instr(NEW.personality, char(19)) = 0
      AND instr(NEW.personality, char(20)) = 0
      AND instr(NEW.personality, char(21)) = 0
      AND instr(NEW.personality, char(22)) = 0
      AND instr(NEW.personality, char(23)) = 0
      AND instr(NEW.personality, char(24)) = 0
      AND instr(NEW.personality, char(25)) = 0
      AND instr(NEW.personality, char(26)) = 0
      AND instr(NEW.personality, char(27)) = 0
      AND instr(NEW.personality, char(28)) = 0
      AND instr(NEW.personality, char(29)) = 0
      AND instr(NEW.personality, char(30)) = 0
      AND instr(NEW.personality, char(31)) = 0
      AND instr(NEW.personality, char(127)) = 0
      AND instr(NEW.personality, char(128)) = 0
      AND instr(NEW.personality, char(129)) = 0
      AND instr(NEW.personality, char(130)) = 0
      AND instr(NEW.personality, char(131)) = 0
      AND instr(NEW.personality, char(132)) = 0
      AND instr(NEW.personality, char(133)) = 0
      AND instr(NEW.personality, char(134)) = 0
      AND instr(NEW.personality, char(135)) = 0
      AND instr(NEW.personality, char(136)) = 0
      AND instr(NEW.personality, char(137)) = 0
      AND instr(NEW.personality, char(138)) = 0
      AND instr(NEW.personality, char(139)) = 0
      AND instr(NEW.personality, char(140)) = 0
      AND instr(NEW.personality, char(141)) = 0
      AND instr(NEW.personality, char(142)) = 0
      AND instr(NEW.personality, char(143)) = 0
      AND instr(NEW.personality, char(144)) = 0
      AND instr(NEW.personality, char(145)) = 0
      AND instr(NEW.personality, char(146)) = 0
      AND instr(NEW.personality, char(147)) = 0
      AND instr(NEW.personality, char(148)) = 0
      AND instr(NEW.personality, char(149)) = 0
      AND instr(NEW.personality, char(150)) = 0
      AND instr(NEW.personality, char(151)) = 0
      AND instr(NEW.personality, char(152)) = 0
      AND instr(NEW.personality, char(153)) = 0
      AND instr(NEW.personality, char(154)) = 0
      AND instr(NEW.personality, char(155)) = 0
      AND instr(NEW.personality, char(156)) = 0
      AND instr(NEW.personality, char(157)) = 0
      AND instr(NEW.personality, char(158)) = 0
      AND instr(NEW.personality, char(159)) = 0
      AND instr(NEW.personality, char(1564)) = 0
      AND instr(NEW.personality, char(8203)) = 0
      AND instr(NEW.personality, char(8204)) = 0
      AND instr(NEW.personality, char(8205)) = 0
      AND instr(NEW.personality, char(8206)) = 0
      AND instr(NEW.personality, char(8207)) = 0
      AND instr(NEW.personality, char(8232)) = 0
      AND instr(NEW.personality, char(8233)) = 0
      AND instr(NEW.personality, char(8234)) = 0
      AND instr(NEW.personality, char(8235)) = 0
      AND instr(NEW.personality, char(8236)) = 0
      AND instr(NEW.personality, char(8237)) = 0
      AND instr(NEW.personality, char(8238)) = 0
      AND instr(NEW.personality, char(8288)) = 0
      AND instr(NEW.personality, char(8294)) = 0
      AND instr(NEW.personality, char(8295)) = 0
      AND instr(NEW.personality, char(8296)) = 0
      AND instr(NEW.personality, char(8297)) = 0
      AND instr(NEW.personality, char(65279)) = 0
      AND instr(NEW.work_principles, char(0)) = 0
      AND instr(NEW.work_principles, char(1)) = 0
      AND instr(NEW.work_principles, char(2)) = 0
      AND instr(NEW.work_principles, char(3)) = 0
      AND instr(NEW.work_principles, char(4)) = 0
      AND instr(NEW.work_principles, char(5)) = 0
      AND instr(NEW.work_principles, char(6)) = 0
      AND instr(NEW.work_principles, char(7)) = 0
      AND instr(NEW.work_principles, char(8)) = 0
      AND instr(NEW.work_principles, char(9)) = 0
      AND instr(NEW.work_principles, char(10)) = 0
      AND instr(NEW.work_principles, char(11)) = 0
      AND instr(NEW.work_principles, char(12)) = 0
      AND instr(NEW.work_principles, char(13)) = 0
      AND instr(NEW.work_principles, char(14)) = 0
      AND instr(NEW.work_principles, char(15)) = 0
      AND instr(NEW.work_principles, char(16)) = 0
      AND instr(NEW.work_principles, char(17)) = 0
      AND instr(NEW.work_principles, char(18)) = 0
      AND instr(NEW.work_principles, char(19)) = 0
      AND instr(NEW.work_principles, char(20)) = 0
      AND instr(NEW.work_principles, char(21)) = 0
      AND instr(NEW.work_principles, char(22)) = 0
      AND instr(NEW.work_principles, char(23)) = 0
      AND instr(NEW.work_principles, char(24)) = 0
      AND instr(NEW.work_principles, char(25)) = 0
      AND instr(NEW.work_principles, char(26)) = 0
      AND instr(NEW.work_principles, char(27)) = 0
      AND instr(NEW.work_principles, char(28)) = 0
      AND instr(NEW.work_principles, char(29)) = 0
      AND instr(NEW.work_principles, char(30)) = 0
      AND instr(NEW.work_principles, char(31)) = 0
      AND instr(NEW.work_principles, char(127)) = 0
      AND instr(NEW.work_principles, char(128)) = 0
      AND instr(NEW.work_principles, char(129)) = 0
      AND instr(NEW.work_principles, char(130)) = 0
      AND instr(NEW.work_principles, char(131)) = 0
      AND instr(NEW.work_principles, char(132)) = 0
      AND instr(NEW.work_principles, char(133)) = 0
      AND instr(NEW.work_principles, char(134)) = 0
      AND instr(NEW.work_principles, char(135)) = 0
      AND instr(NEW.work_principles, char(136)) = 0
      AND instr(NEW.work_principles, char(137)) = 0
      AND instr(NEW.work_principles, char(138)) = 0
      AND instr(NEW.work_principles, char(139)) = 0
      AND instr(NEW.work_principles, char(140)) = 0
      AND instr(NEW.work_principles, char(141)) = 0
      AND instr(NEW.work_principles, char(142)) = 0
      AND instr(NEW.work_principles, char(143)) = 0
      AND instr(NEW.work_principles, char(144)) = 0
      AND instr(NEW.work_principles, char(145)) = 0
      AND instr(NEW.work_principles, char(146)) = 0
      AND instr(NEW.work_principles, char(147)) = 0
      AND instr(NEW.work_principles, char(148)) = 0
      AND instr(NEW.work_principles, char(149)) = 0
      AND instr(NEW.work_principles, char(150)) = 0
      AND instr(NEW.work_principles, char(151)) = 0
      AND instr(NEW.work_principles, char(152)) = 0
      AND instr(NEW.work_principles, char(153)) = 0
      AND instr(NEW.work_principles, char(154)) = 0
      AND instr(NEW.work_principles, char(155)) = 0
      AND instr(NEW.work_principles, char(156)) = 0
      AND instr(NEW.work_principles, char(157)) = 0
      AND instr(NEW.work_principles, char(158)) = 0
      AND instr(NEW.work_principles, char(159)) = 0
      AND instr(NEW.work_principles, char(1564)) = 0
      AND instr(NEW.work_principles, char(8203)) = 0
      AND instr(NEW.work_principles, char(8204)) = 0
      AND instr(NEW.work_principles, char(8205)) = 0
      AND instr(NEW.work_principles, char(8206)) = 0
      AND instr(NEW.work_principles, char(8207)) = 0
      AND instr(NEW.work_principles, char(8232)) = 0
      AND instr(NEW.work_principles, char(8233)) = 0
      AND instr(NEW.work_principles, char(8234)) = 0
      AND instr(NEW.work_principles, char(8235)) = 0
      AND instr(NEW.work_principles, char(8236)) = 0
      AND instr(NEW.work_principles, char(8237)) = 0
      AND instr(NEW.work_principles, char(8238)) = 0
      AND instr(NEW.work_principles, char(8288)) = 0
      AND instr(NEW.work_principles, char(8294)) = 0
      AND instr(NEW.work_principles, char(8295)) = 0
      AND instr(NEW.work_principles, char(8296)) = 0
      AND instr(NEW.work_principles, char(8297)) = 0
      AND instr(NEW.work_principles, char(65279)) = 0
      AND instr(NEW.relationship_boundaries, char(0)) = 0
      AND instr(NEW.relationship_boundaries, char(1)) = 0
      AND instr(NEW.relationship_boundaries, char(2)) = 0
      AND instr(NEW.relationship_boundaries, char(3)) = 0
      AND instr(NEW.relationship_boundaries, char(4)) = 0
      AND instr(NEW.relationship_boundaries, char(5)) = 0
      AND instr(NEW.relationship_boundaries, char(6)) = 0
      AND instr(NEW.relationship_boundaries, char(7)) = 0
      AND instr(NEW.relationship_boundaries, char(8)) = 0
      AND instr(NEW.relationship_boundaries, char(9)) = 0
      AND instr(NEW.relationship_boundaries, char(10)) = 0
      AND instr(NEW.relationship_boundaries, char(11)) = 0
      AND instr(NEW.relationship_boundaries, char(12)) = 0
      AND instr(NEW.relationship_boundaries, char(13)) = 0
      AND instr(NEW.relationship_boundaries, char(14)) = 0
      AND instr(NEW.relationship_boundaries, char(15)) = 0
      AND instr(NEW.relationship_boundaries, char(16)) = 0
      AND instr(NEW.relationship_boundaries, char(17)) = 0
      AND instr(NEW.relationship_boundaries, char(18)) = 0
      AND instr(NEW.relationship_boundaries, char(19)) = 0
      AND instr(NEW.relationship_boundaries, char(20)) = 0
      AND instr(NEW.relationship_boundaries, char(21)) = 0
      AND instr(NEW.relationship_boundaries, char(22)) = 0
      AND instr(NEW.relationship_boundaries, char(23)) = 0
      AND instr(NEW.relationship_boundaries, char(24)) = 0
      AND instr(NEW.relationship_boundaries, char(25)) = 0
      AND instr(NEW.relationship_boundaries, char(26)) = 0
      AND instr(NEW.relationship_boundaries, char(27)) = 0
      AND instr(NEW.relationship_boundaries, char(28)) = 0
      AND instr(NEW.relationship_boundaries, char(29)) = 0
      AND instr(NEW.relationship_boundaries, char(30)) = 0
      AND instr(NEW.relationship_boundaries, char(31)) = 0
      AND instr(NEW.relationship_boundaries, char(127)) = 0
      AND instr(NEW.relationship_boundaries, char(128)) = 0
      AND instr(NEW.relationship_boundaries, char(129)) = 0
      AND instr(NEW.relationship_boundaries, char(130)) = 0
      AND instr(NEW.relationship_boundaries, char(131)) = 0
      AND instr(NEW.relationship_boundaries, char(132)) = 0
      AND instr(NEW.relationship_boundaries, char(133)) = 0
      AND instr(NEW.relationship_boundaries, char(134)) = 0
      AND instr(NEW.relationship_boundaries, char(135)) = 0
      AND instr(NEW.relationship_boundaries, char(136)) = 0
      AND instr(NEW.relationship_boundaries, char(137)) = 0
      AND instr(NEW.relationship_boundaries, char(138)) = 0
      AND instr(NEW.relationship_boundaries, char(139)) = 0
      AND instr(NEW.relationship_boundaries, char(140)) = 0
      AND instr(NEW.relationship_boundaries, char(141)) = 0
      AND instr(NEW.relationship_boundaries, char(142)) = 0
      AND instr(NEW.relationship_boundaries, char(143)) = 0
      AND instr(NEW.relationship_boundaries, char(144)) = 0
      AND instr(NEW.relationship_boundaries, char(145)) = 0
      AND instr(NEW.relationship_boundaries, char(146)) = 0
      AND instr(NEW.relationship_boundaries, char(147)) = 0
      AND instr(NEW.relationship_boundaries, char(148)) = 0
      AND instr(NEW.relationship_boundaries, char(149)) = 0
      AND instr(NEW.relationship_boundaries, char(150)) = 0
      AND instr(NEW.relationship_boundaries, char(151)) = 0
      AND instr(NEW.relationship_boundaries, char(152)) = 0
      AND instr(NEW.relationship_boundaries, char(153)) = 0
      AND instr(NEW.relationship_boundaries, char(154)) = 0
      AND instr(NEW.relationship_boundaries, char(155)) = 0
      AND instr(NEW.relationship_boundaries, char(156)) = 0
      AND instr(NEW.relationship_boundaries, char(157)) = 0
      AND instr(NEW.relationship_boundaries, char(158)) = 0
      AND instr(NEW.relationship_boundaries, char(159)) = 0
      AND instr(NEW.relationship_boundaries, char(1564)) = 0
      AND instr(NEW.relationship_boundaries, char(8203)) = 0
      AND instr(NEW.relationship_boundaries, char(8204)) = 0
      AND instr(NEW.relationship_boundaries, char(8205)) = 0
      AND instr(NEW.relationship_boundaries, char(8206)) = 0
      AND instr(NEW.relationship_boundaries, char(8207)) = 0
      AND instr(NEW.relationship_boundaries, char(8232)) = 0
      AND instr(NEW.relationship_boundaries, char(8233)) = 0
      AND instr(NEW.relationship_boundaries, char(8234)) = 0
      AND instr(NEW.relationship_boundaries, char(8235)) = 0
      AND instr(NEW.relationship_boundaries, char(8236)) = 0
      AND instr(NEW.relationship_boundaries, char(8237)) = 0
      AND instr(NEW.relationship_boundaries, char(8238)) = 0
      AND instr(NEW.relationship_boundaries, char(8288)) = 0
      AND instr(NEW.relationship_boundaries, char(8294)) = 0
      AND instr(NEW.relationship_boundaries, char(8295)) = 0
      AND instr(NEW.relationship_boundaries, char(8296)) = 0
      AND instr(NEW.relationship_boundaries, char(8297)) = 0
      AND instr(NEW.relationship_boundaries, char(65279)) = 0
      AND instr(NEW.reason, char(0)) = 0
      AND instr(NEW.reason, char(1)) = 0
      AND instr(NEW.reason, char(2)) = 0
      AND instr(NEW.reason, char(3)) = 0
      AND instr(NEW.reason, char(4)) = 0
      AND instr(NEW.reason, char(5)) = 0
      AND instr(NEW.reason, char(6)) = 0
      AND instr(NEW.reason, char(7)) = 0
      AND instr(NEW.reason, char(8)) = 0
      AND instr(NEW.reason, char(9)) = 0
      AND instr(NEW.reason, char(10)) = 0
      AND instr(NEW.reason, char(11)) = 0
      AND instr(NEW.reason, char(12)) = 0
      AND instr(NEW.reason, char(13)) = 0
      AND instr(NEW.reason, char(14)) = 0
      AND instr(NEW.reason, char(15)) = 0
      AND instr(NEW.reason, char(16)) = 0
      AND instr(NEW.reason, char(17)) = 0
      AND instr(NEW.reason, char(18)) = 0
      AND instr(NEW.reason, char(19)) = 0
      AND instr(NEW.reason, char(20)) = 0
      AND instr(NEW.reason, char(21)) = 0
      AND instr(NEW.reason, char(22)) = 0
      AND instr(NEW.reason, char(23)) = 0
      AND instr(NEW.reason, char(24)) = 0
      AND instr(NEW.reason, char(25)) = 0
      AND instr(NEW.reason, char(26)) = 0
      AND instr(NEW.reason, char(27)) = 0
      AND instr(NEW.reason, char(28)) = 0
      AND instr(NEW.reason, char(29)) = 0
      AND instr(NEW.reason, char(30)) = 0
      AND instr(NEW.reason, char(31)) = 0
      AND instr(NEW.reason, char(127)) = 0
      AND instr(NEW.reason, char(128)) = 0
      AND instr(NEW.reason, char(129)) = 0
      AND instr(NEW.reason, char(130)) = 0
      AND instr(NEW.reason, char(131)) = 0
      AND instr(NEW.reason, char(132)) = 0
      AND instr(NEW.reason, char(133)) = 0
      AND instr(NEW.reason, char(134)) = 0
      AND instr(NEW.reason, char(135)) = 0
      AND instr(NEW.reason, char(136)) = 0
      AND instr(NEW.reason, char(137)) = 0
      AND instr(NEW.reason, char(138)) = 0
      AND instr(NEW.reason, char(139)) = 0
      AND instr(NEW.reason, char(140)) = 0
      AND instr(NEW.reason, char(141)) = 0
      AND instr(NEW.reason, char(142)) = 0
      AND instr(NEW.reason, char(143)) = 0
      AND instr(NEW.reason, char(144)) = 0
      AND instr(NEW.reason, char(145)) = 0
      AND instr(NEW.reason, char(146)) = 0
      AND instr(NEW.reason, char(147)) = 0
      AND instr(NEW.reason, char(148)) = 0
      AND instr(NEW.reason, char(149)) = 0
      AND instr(NEW.reason, char(150)) = 0
      AND instr(NEW.reason, char(151)) = 0
      AND instr(NEW.reason, char(152)) = 0
      AND instr(NEW.reason, char(153)) = 0
      AND instr(NEW.reason, char(154)) = 0
      AND instr(NEW.reason, char(155)) = 0
      AND instr(NEW.reason, char(156)) = 0
      AND instr(NEW.reason, char(157)) = 0
      AND instr(NEW.reason, char(158)) = 0
      AND instr(NEW.reason, char(159)) = 0
      AND instr(NEW.reason, char(1564)) = 0
      AND instr(NEW.reason, char(8203)) = 0
      AND instr(NEW.reason, char(8204)) = 0
      AND instr(NEW.reason, char(8205)) = 0
      AND instr(NEW.reason, char(8206)) = 0
      AND instr(NEW.reason, char(8207)) = 0
      AND instr(NEW.reason, char(8232)) = 0
      AND instr(NEW.reason, char(8233)) = 0
      AND instr(NEW.reason, char(8234)) = 0
      AND instr(NEW.reason, char(8235)) = 0
      AND instr(NEW.reason, char(8236)) = 0
      AND instr(NEW.reason, char(8237)) = 0
      AND instr(NEW.reason, char(8238)) = 0
      AND instr(NEW.reason, char(8288)) = 0
      AND instr(NEW.reason, char(8294)) = 0
      AND instr(NEW.reason, char(8295)) = 0
      AND instr(NEW.reason, char(8296)) = 0
      AND instr(NEW.reason, char(8297)) = 0
      AND instr(NEW.reason, char(65279)) = 0
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion self suggestion text');
END;

-- Rows are born pending only. The source summary must exist with the same thread_id / version
-- and be an active row belonging to the singleton identity's owner. Review state columns cannot
-- be supplied by an insert caller.
CREATE TRIGGER trg_sf_companion_self_suggestions_insert_guard
BEFORE INSERT ON sf_companion_self_suggestions
WHEN NEW.review_status <> 'pending'
  OR NEW.reviewed_at IS NOT NULL
  OR NEW.accepted_revision_id IS NOT NULL
  OR NEW.invalid_reason IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM sf_companion_thread_summaries s
     WHERE s.id = NEW.source_summary_id
       AND s.thread_id = NEW.source_thread_id
       AND s.version = NEW.source_summary_version
       AND s.status = 'active'
       AND s.owner_id = (SELECT owner_id FROM sf_companion_identity WHERE singleton = 1)
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid companion self suggestion insert');
END;

-- Only pending -> accepted | dismissed | invalid. Every content/provenance column is immutable.
CREATE TRIGGER trg_sf_companion_self_suggestions_transition
BEFORE UPDATE ON sf_companion_self_suggestions
WHEN NOT (
  OLD.review_status = 'pending'
  AND NEW.review_status IN ('accepted','dismissed','invalid')
  AND NEW.id IS OLD.id
  AND NEW.companion_id IS OLD.companion_id
  AND NEW.source_thread_id IS OLD.source_thread_id
  AND NEW.source_summary_id IS OLD.source_summary_id
  AND NEW.source_summary_version IS OLD.source_summary_version
  AND NEW.base_active_revision_id IS OLD.base_active_revision_id
  AND NEW.base_active_revision_version IS OLD.base_active_revision_version
  AND NEW.expression IS OLD.expression
  AND NEW.personality IS OLD.personality
  AND NEW.work_principles IS OLD.work_principles
  AND NEW.relationship_boundaries IS OLD.relationship_boundaries
  AND NEW.reason IS OLD.reason
  AND NEW.dedupe_key IS OLD.dedupe_key
  AND NEW.proposed_at IS OLD.proposed_at
  AND NEW.reviewed_at IS NOT NULL
  AND julianday(NEW.reviewed_at) >= julianday(OLD.proposed_at)
  AND (
    (NEW.review_status = 'accepted' AND NEW.accepted_revision_id IS NOT NULL
      AND NEW.invalid_reason IS NULL)
    OR (NEW.review_status = 'dismissed' AND NEW.accepted_revision_id IS NULL
      AND NEW.invalid_reason IS NULL)
    OR (NEW.review_status = 'invalid' AND NEW.accepted_revision_id IS NULL
      AND NEW.invalid_reason IS NOT NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion self suggestion transition; terminal rows are immutable');
END;

CREATE TRIGGER trg_sf_companion_self_suggestions_terminal_immutable
BEFORE UPDATE ON sf_companion_self_suggestions
WHEN OLD.review_status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'terminal companion self suggestion is immutable');
END;

-- Direct deletion is forbidden; only deleting the owning thread cascades suggestions away.
CREATE TRIGGER trg_sf_companion_self_suggestions_no_delete
BEFORE DELETE ON sf_companion_self_suggestions
WHEN EXISTS (SELECT 1 FROM sf_companion_threads t WHERE t.id = OLD.source_thread_id)
BEGIN
  SELECT RAISE(ABORT, 'companion self suggestions are retained and cannot be deleted');
END;

ANALYZE;