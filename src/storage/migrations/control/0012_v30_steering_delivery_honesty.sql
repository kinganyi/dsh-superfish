-- @disable-foreign-keys
-- SuperFish v3.0 Control DB — honest steering delivery receipt states (v11 -> v12).
--
-- The v2.4 `delivery_status` CHECK only modelled "host accepted the prompt" as `delivered`.
-- A prompt is in fact only admitted to the target Session inbox by DSH `sessionController.prompt`;
-- a Session with no selected model, or with a model absent from the provider catalog, accepts the
-- inbox item and then fails its turn (UNKNOWN_MODEL / no provider-model). Two honest states are
-- added so receipts never claim more than what was verified:
--   * `queued`      — the host accepted the prompt into the target Session inbox; the target model
--                     is configured/available, but the turn has NOT been confirmed yet.
--   * `unavailable` — the target cannot respond (no model selected / model unavailable / run failed
--                     with a model-unavailable error); nothing was processed.
-- Legacy rows and the existing `recorded/pending/delivered/partial/skipped/failed` values stay
-- valid. `sf_room_messages` is rebuilt losslessly because SQLite cannot alter a CHECK constraint;
-- all rows, ids, json payloads and the two room/thread indexes are preserved.
-- Incoming `sf_goal_proposals.source_message_id` foreign keys keep referencing `sf_room_messages`
-- by name and are verified by the migration runner's `PRAGMA foreign_key_check` afterwards.

CREATE TABLE sf_room_messages_v30_new (
  message_id          TEXT PRIMARY KEY,
  room_id             TEXT NOT NULL REFERENCES sf_rooms (room_id) ON DELETE CASCADE,
  session_uid         TEXT REFERENCES sf_sessions (session_uid),
  bot_id              TEXT REFERENCES sf_bots (bot_id),
  actor               TEXT NOT NULL,
  kind                TEXT NOT NULL DEFAULT 'broadcast'
                      CHECK (kind IN ('broadcast', 'handoff', 'status', 'decision')),
  body                TEXT NOT NULL CHECK (length(trim(body)) > 0),
  refs_json           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(refs_json)),
  created_at          TEXT NOT NULL,
  thread_id           TEXT,
  hop_count           INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0 AND hop_count <= 16),
  mentions_json       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json)),
  delivery_status     TEXT NOT NULL DEFAULT 'recorded'
                      CHECK (delivery_status IN (
                        'recorded', 'pending', 'queued', 'delivered', 'partial', 'skipped', 'failed', 'unavailable'
                      )),
  delivery_detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(delivery_detail_json)),
  attachments_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json))
);

INSERT INTO sf_room_messages_v30_new (
  message_id, room_id, session_uid, bot_id, actor, kind, body, refs_json, created_at,
  thread_id, hop_count, mentions_json, delivery_status, delivery_detail_json, attachments_json
)
SELECT
  message_id, room_id, session_uid, bot_id, actor, kind, body, refs_json, created_at,
  thread_id, hop_count, mentions_json, delivery_status, delivery_detail_json, attachments_json
FROM sf_room_messages;

DROP TABLE sf_room_messages;
ALTER TABLE sf_room_messages_v30_new RENAME TO sf_room_messages;

CREATE INDEX idx_sf_room_messages_room
  ON sf_room_messages (room_id, created_at DESC);
CREATE INDEX idx_sf_room_messages_thread
  ON sf_room_messages (room_id, thread_id, created_at ASC);
