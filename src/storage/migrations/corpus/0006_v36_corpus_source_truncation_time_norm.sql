-- SuperFish 3.0 W3 corpus G3-Y2 + G3-Y3 (corpus v5 -> v6).
--
-- 1. Persist per-segment source-truncation facts. Columns are nullable: pre-v6 rows stay
--    NULL (unknown) — never backfilled with a fabricated false.
-- 2. Normalize legacy time text to the fixed 24-char UTC millisecond ISO form
--    (YYYY-MM-DDTHH:mm:ss.sssZ) so the existing last_event_at / occurred_at indexes keep
--    answering plain text range comparisons after the timezone offset is honoured.
--
-- Additive only: no table rebuild, no row count change.
--
-- W4 O5 + Y2 hardening (this migration never shipped; safe to amend before first release):
--  - the legacy-shape predicate also checks the T separator (a space-separated 24-char
--    value was previously skipped by both the sentinel index and every UPDATE);
--  - session aggregate repair is one pre-aggregation (GROUP BY into a temp table) instead
--    of up to four correlated subqueries per affected session, and it only uses valid
--    24-char UTC values, never lets last_event_at move backwards;
--  - invalid residual text stays untouched and can never win a MIN/MAX comparison.

ALTER TABLE corpus_segment ADD COLUMN source_truncated INTEGER;
ALTER TABLE corpus_segment ADD COLUMN source_original_chars INTEGER;

-- Cheap sentinel for any legacy-shaped value (empty after this migration normalizes them).
CREATE INDEX IF NOT EXISTS ix_cses_last_event_at_legacy
  ON corpus_session (last_event_at)
  WHERE length(last_event_at) <> 24 OR substr(last_event_at, -1) <> 'Z' OR substr(last_event_at, 11, 1) <> 'T';

CREATE TEMP TABLE IF NOT EXISTS _w3_corpus_legacy_time_sessions (
  host TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (host, session_id)
);
DELETE FROM _w3_corpus_legacy_time_sessions;
INSERT OR IGNORE INTO _w3_corpus_legacy_time_sessions (host, session_id)
  SELECT DISTINCT host, session_id FROM corpus_segment
   WHERE length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z' OR substr(occurred_at, 11, 1) <> 'T';

UPDATE corpus_segment
   SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)
 WHERE (length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z' OR substr(occurred_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS NOT NULL;

UPDATE corpus_session
   SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at)
 WHERE started_at IS NOT NULL
   AND (length(started_at) <> 24 OR substr(started_at, -1) <> 'Z' OR substr(started_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS NOT NULL;

UPDATE corpus_session
   SET last_event_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_event_at)
 WHERE last_event_at IS NOT NULL
   AND (length(last_event_at) <> 24 OR substr(last_event_at, -1) <> 'Z' OR substr(last_event_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', last_event_at) IS NOT NULL;

UPDATE corpus_volumes
   SET min_occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', min_occurred_at)
 WHERE min_occurred_at IS NOT NULL
   AND (length(min_occurred_at) <> 24 OR substr(min_occurred_at, -1) <> 'Z' OR substr(min_occurred_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', min_occurred_at) IS NOT NULL;

UPDATE corpus_volumes
   SET max_occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', max_occurred_at)
 WHERE max_occurred_at IS NOT NULL
   AND (length(max_occurred_at) <> 24 OR substr(max_occurred_at, -1) <> 'Z' OR substr(max_occurred_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', max_occurred_at) IS NOT NULL;

UPDATE corpus_degraded
   SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)
 WHERE (length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z' OR substr(occurred_at, 11, 1) <> 'T')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS NOT NULL;

-- Recompute the session aggregates for the sessions whose segment times were normalized:
-- the old textual MIN/MAX may have picked a timezone-offset string as "max" or "min".
-- One GROUP BY pre-aggregation over only valid-shaped 24-char UTC values replaces up to
-- four correlated subqueries per session. Invalid residual strings never enter the bounds.
CREATE TEMP TABLE IF NOT EXISTS _w3_corpus_session_bounds (
  host TEXT NOT NULL,
  session_id TEXT NOT NULL,
  min_occ TEXT,
  max_occ TEXT,
  PRIMARY KEY (host, session_id)
);
DELETE FROM _w3_corpus_session_bounds;
INSERT INTO _w3_corpus_session_bounds (host, session_id, min_occ, max_occ)
  SELECT s.host, s.session_id, MIN(s.occurred_at), MAX(s.occurred_at)
    FROM corpus_segment s
    JOIN _w3_corpus_legacy_time_sessions t
      ON t.host = s.host AND t.session_id = s.session_id
   WHERE s.occurred_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
   GROUP BY s.host, s.session_id;

UPDATE corpus_session AS cs
   SET started_at = CASE
         WHEN b.min_occ IS NOT NULL
          AND (cs.started_at IS NULL
               OR length(cs.started_at) <> 24
               OR substr(cs.started_at, -1) <> 'Z'
               OR substr(cs.started_at, 11, 1) <> 'T'
               OR b.min_occ < cs.started_at)
         THEN b.min_occ
         ELSE cs.started_at
       END,
       last_event_at = CASE
         WHEN b.max_occ IS NOT NULL
          AND (cs.last_event_at IS NULL
               OR length(cs.last_event_at) <> 24
               OR substr(cs.last_event_at, -1) <> 'Z'
               OR substr(cs.last_event_at, 11, 1) <> 'T'
               OR b.max_occ > cs.last_event_at)
         THEN b.max_occ
         ELSE cs.last_event_at
       END
  FROM _w3_corpus_session_bounds AS b
 WHERE b.host = cs.host AND b.session_id = cs.session_id;

DROP TABLE _w3_corpus_session_bounds;
DROP TABLE _w3_corpus_legacy_time_sessions;
