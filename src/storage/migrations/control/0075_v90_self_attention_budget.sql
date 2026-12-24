CREATE TABLE IF NOT EXISTS sf_self_attention_rules (
  subject_id      TEXT NOT NULL PRIMARY KEY CHECK (length(trim(subject_id)) > 0),
  cooldown_until  TEXT,
  muted_until     TEXT,
  correction_note TEXT CHECK (length(trim(correction_note)) > 0),
  suppress_count  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(suppress_count) = 'integer' AND suppress_count >= 0),
  last_nudged_at  TEXT,
  updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_self_attention_events (
  event_id    TEXT NOT NULL PRIMARY KEY CHECK (length(trim(event_id)) > 0),
  subject_id  TEXT NOT NULL REFERENCES sf_self_attention_rules(subject_id),
  decision    TEXT NOT NULL CHECK (decision IN ('remind','stay_silent')),
  reason_code TEXT NOT NULL,
  detail      TEXT,
  actor       TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  created_at  TEXT NOT NULL,
  CHECK ((decision = 'remind' AND reason_code = 'REMIND_ALLOWED') OR
         (decision = 'stay_silent' AND reason_code IN ('SUBJECT_MUTED_BY_USER','RESPECTS_PRIOR_CORRECTION',
           'USER_DO_NOT_DISTURB','COOLDOWN_ACTIVE','USER_BUSY_LOW_URGENCY')))
);
CREATE INDEX IF NOT EXISTS idx_sf_self_attention_recent ON sf_self_attention_events(created_at);
CREATE INDEX IF NOT EXISTS idx_sf_self_attention_subject
  ON sf_self_attention_events(subject_id, decision, created_at);
