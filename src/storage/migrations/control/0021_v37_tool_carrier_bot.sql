-- SuperFish v3.7 Control DB — BOT kind (`agent` | `tool_carrier`), control v20 -> v21.
--
-- Purely additive for existing rows: every legacy sf_bots row becomes `agent` through the column
-- default. The existing partial unique index for the single flagship BOT is kept unchanged.
-- SQLite can add a NOT NULL column with a constant default + CHECK in place, so no table rebuild
-- is needed. A pair of triggers adds the cross-column invariant that a tool carrier can never be
-- the flagship BOT (including via a later UPDATE that flips kind/is_flagship).

ALTER TABLE sf_bots
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent'
  CHECK (kind IN ('agent', 'tool_carrier'));

CREATE TRIGGER trg_sf_bots_tool_carrier_not_flagship_insert
BEFORE INSERT ON sf_bots
WHEN NEW.kind = 'tool_carrier' AND NEW.is_flagship = 1
BEGIN
  SELECT RAISE(ABORT, 'BOT_TOOL_CARRIER_CANNOT_BE_FLAGSHIP: tool_carrier BOT cannot be the flagship BOT');
END;

CREATE TRIGGER trg_sf_bots_tool_carrier_not_flagship_update
BEFORE UPDATE OF kind, is_flagship ON sf_bots
WHEN NEW.kind = 'tool_carrier' AND NEW.is_flagship = 1
BEGIN
  SELECT RAISE(ABORT, 'BOT_TOOL_CARRIER_CANNOT_BE_FLAGSHIP: tool_carrier BOT cannot be the flagship BOT');
END;

ANALYZE;
