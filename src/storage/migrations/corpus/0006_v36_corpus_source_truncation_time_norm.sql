-- SuperFish 3.0 W3 corpus G3-Y2 + G3-Y3 (corpus v5 -> v6).
--
-- 1. Persist per-segment source-truncation facts. Columns are nullable: pre-v6 rows stay
--    NULL (unknown) — never backfilled with a fabricated false.
-- 2. Normalize legacy time text to the fixed 24-char UTC millisecond ISO form
--    (YYYY-MM-DDTHH:mm:ss.sssZ) so the existing last_event_at / occurred_at indexes keep
--    answering plain text range comparisons after the timezone offset is honoured.
--
-- Additive only: no table rebuild, no row count change.

ALTER TABLE corpus_segment ADD COLUMN source_truncated INTEGER;
ALTER TABLE corpus_segment ADD COLUMN source_original_chars INTEGER;

-- Cheap sentinel for any legacy-shaped value (empty after this migration normalizes them).
CREATE INDEX IF NOT EXISTS ix_cses_last_event_at_legacy
  ON corpus_session (last_event_at)
  WHERE length(last_event_at) <> 24 OR substr(last_event_at, -1) <> 'Z';

CREATE TEMP TABLE IF NOT EXISTS _w3_corpus_legacy_time_sessions (
  host TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (host, session_id)
);
DELETE FROM _w3_corpus_legacy_time_sessions;
INSERT OR IGNORE INTO _w3_corpus_legacy_time_sessions (host, session_id)
  SELECT DISTINCT host, session_id FROM corpus_segment
   WHERE length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z';

UPDATE corpus_segment
   SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)
 WHERE (length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS NOT NULL;

UPDATE corpus_session
   SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at)
 WHERE started_at IS NOT NULL
   AND (length(started_at) <> 24 OR substr(started_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS NOT NULL;

UPDATE corpus_session
   SET last_event_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_event_at)
 WHERE last_event_at IS NOT NULL
   AND (length(last_event_at) <> 24 OR substr(last_event_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', last_event_at) IS NOT NULL;

UPDATE corpus_volumes
   SET min_occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', min_occurred_at)
 WHERE min_occurred_at IS NOT NULL
   AND (length(min_occurred_at) <> 24 OR substr(min_occurred_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', min_occurred_at) IS NOT NULL;

UPDATE corpus_volumes
   SET max_occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', max_occurred_at)
 WHERE max_occurred_at IS NOT NULL
   AND (length(max_occurred_at) <> 24 OR substr(max_occurred_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', max_occurred_at) IS NOT NULL;

UPDATE corpus_degraded
   SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)
 WHERE (length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z')
   AND strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS NOT NULL;

-- Recompute the session aggregates for the sessions whose segment times were normalized:
-- the old textual MIN/MAX may have picked a timezone-offset string as "max" or "min".
UPDATE corpus_session
   SET last_event_at = COALESCE(
         (SELECT MAX(s.occurred_at) FROM corpus_segment s
           WHERE s.host = corpus_session.host AND s.session_id = corpus_session.session_id),
         last_event_at),
       started_at = CASE
         WHEN (SELECT MIN(s.occurred_at) FROM corpus_segment s
                WHERE s.host = corpus_session.host AND s.session_id = corpus_session.session_id) IS NOT NULL
          AND (started_at IS NULL OR
               (SELECT MIN(s.occurred_at) FROM corpus_segment s
                 WHERE s.host = corpus_session.host AND s.session_id = corpus_session.session_id) < started_at)
         THEN (SELECT MIN(s.occurred_at) FROM corpus_segment s
                WHERE s.host = corpus_session.host AND s.session_id = corpus_session.session_id)
         ELSE started_at
       END
 WHERE EXISTS (
   SELECT 1 FROM _w3_corpus_legacy_time_sessions t
    WHERE t.host = corpus_session.host AND t.session_id = corpus_session.session_id
 );

DROP TABLE _w3_corpus_legacy_time_sessions;
