-- v2.9 (2026-12-15): owner-authorized AI admission judgment + optional admission note.
-- `admission_note`: optional note the owner writes in the review pane; at adoption it is appended
-- to the published memory body as “录入说明：…” while the original proposal stays untouched.
-- `ai_delegation_json`: explicit owner authorization for the AI judge to decide this admission
-- (pending -> done/failed), keeping taskId / authorizationId / reason / model / confidence.
ALTER TABLE mem_admissions ADD COLUMN admission_note TEXT;
ALTER TABLE mem_admissions ADD COLUMN ai_delegation_json TEXT;
