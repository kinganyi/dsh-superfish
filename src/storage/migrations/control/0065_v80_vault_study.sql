-- WP2: sourceTruthNodeId is stored as a truth_node link, never as a second pointer.
CREATE TABLE sf_vault_notes (
  note_id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array'),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_sf_vault_notes_search ON sf_vault_notes(archived, folder, updated_at DESC, note_id);
CREATE TABLE sf_vault_note_versions (
  note_id TEXT NOT NULL REFERENCES sf_vault_notes(note_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  tags_json TEXT NOT NULL CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array'),
  edit_summary TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (note_id, version)
);
CREATE TRIGGER trg_sf_vault_versions_no_update BEFORE UPDATE ON sf_vault_note_versions
BEGIN SELECT RAISE(ABORT, 'VAULT_VERSION_IMMUTABLE'); END;
CREATE TRIGGER trg_sf_vault_versions_no_delete BEFORE DELETE ON sf_vault_note_versions
BEGIN SELECT RAISE(ABORT, 'VAULT_VERSION_IMMUTABLE'); END;
CREATE TABLE sf_vault_note_links (
  link_id TEXT PRIMARY KEY NOT NULL,
  note_id TEXT NOT NULL REFERENCES sf_vault_notes(note_id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('truth_node','artifact','corpus_log','file_path','note')),
  target_ref TEXT NOT NULL,
  anchor_text TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (note_id, target_kind, target_ref)
);
CREATE INDEX idx_sf_vault_links_target ON sf_vault_note_links(target_kind, target_ref);

CREATE TABLE sf_kg_entities (
  entity_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  canonical_key TEXT NOT NULL UNIQUE,
  attrs_json TEXT CHECK (attrs_json IS NULL OR json_valid(attrs_json)),
  updated_at TEXT NOT NULL
);
CREATE TABLE sf_kg_relations (
  rel_id TEXT PRIMARY KEY NOT NULL,
  subject_id TEXT NOT NULL REFERENCES sf_kg_entities(entity_id),
  predicate TEXT NOT NULL,
  object_id TEXT NOT NULL REFERENCES sf_kg_entities(entity_id),
  evidence_note_id TEXT REFERENCES sf_vault_notes(note_id),
  truth_node_id TEXT REFERENCES sf_truth_nodes(node_id),
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence BETWEEN 0 AND 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retracted')),
  created_at TEXT NOT NULL,
  CHECK (length(trim(coalesce(evidence_note_id,''))) > 0 OR length(trim(coalesce(truth_node_id,''))) > 0),
  UNIQUE (subject_id, predicate, object_id)
);
CREATE INDEX idx_sf_kg_relations_object ON sf_kg_relations(object_id, status);
CREATE INDEX idx_sf_kg_relations_note ON sf_kg_relations(evidence_note_id);
CREATE INDEX idx_sf_kg_relations_truth ON sf_kg_relations(truth_node_id);