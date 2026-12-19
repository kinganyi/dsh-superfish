-- SuperFish Wave2 DB-Y1 — corpus_session.tool_stats_json write guards (corpus v4 -> v5).
--
-- Additive, zero-rebuild: existing rows are left untouched (the fold path already reads through
-- parseExistingToolStats' guarded parser). New writes must be valid JSON; this avoids rebuilding
-- the 572 MB hot corpus DB just to add a CHECK to one small column.

CREATE TRIGGER IF NOT EXISTS trg_corpus_session_tool_stats_json_bi
BEFORE INSERT ON corpus_session
WHEN json_valid(NEW.tool_stats_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'corpus_session.tool_stats_json must be valid JSON');
END;
CREATE TRIGGER IF NOT EXISTS trg_corpus_session_tool_stats_json_bu
BEFORE UPDATE OF tool_stats_json ON corpus_session
WHEN json_valid(NEW.tool_stats_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'corpus_session.tool_stats_json must be valid JSON');
END;
