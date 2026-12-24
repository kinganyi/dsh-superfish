-- WP2: provenance edges point from a source to its dependent, including supports.
CREATE TABLE sf_truth_nodes (
  node_id TEXT PRIMARY KEY NOT NULL,
  node_kind TEXT NOT NULL CHECK (node_kind IN ('utterance','fact','memory','summary','rule','artifact_note')),
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  normalized_sha256 TEXT NOT NULL CHECK (length(normalized_sha256) = 64),
  simhash TEXT NOT NULL CHECK (length(simhash) = 16 AND simhash NOT GLOB '*[^0-9a-f]*'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('human_utterance','corpus_derived','model_inferred','manual_edit','imported_doc')),
  source_ref TEXT,
  author_actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale','forgotten')),
  stale_reason TEXT,
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence BETWEEN 0 AND 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_sf_truth_nodes_status ON sf_truth_nodes(status);
CREATE INDEX idx_sf_truth_nodes_sha ON sf_truth_nodes(content_sha256);

CREATE TABLE sf_truth_node_revisions (
  node_id TEXT NOT NULL REFERENCES sf_truth_nodes(node_id),
  version INTEGER NOT NULL CHECK (version >= 1),
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','stale','forgotten')),
  change_reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, version)
);
CREATE TRIGGER trg_sf_truth_revisions_no_update BEFORE UPDATE ON sf_truth_node_revisions
BEGIN SELECT RAISE(ABORT, 'TRUTH_REVISION_IMMUTABLE'); END;
CREATE TRIGGER trg_sf_truth_revisions_no_delete BEFORE DELETE ON sf_truth_node_revisions
BEGIN SELECT RAISE(ABORT, 'TRUTH_REVISION_IMMUTABLE'); END;

CREATE TABLE sf_truth_edges (
  edge_id TEXT PRIMARY KEY NOT NULL,
  parent_node_id TEXT NOT NULL REFERENCES sf_truth_nodes(node_id),
  child_node_id TEXT NOT NULL REFERENCES sf_truth_nodes(node_id),
  relation TEXT NOT NULL CHECK (relation IN ('derived_from','summarizes','supports')),
  created_at TEXT NOT NULL,
  CHECK (parent_node_id <> child_node_id),
  UNIQUE (parent_node_id, child_node_id, relation)
);
CREATE INDEX idx_sf_truth_edges_child ON sf_truth_edges(child_node_id, parent_node_id);

CREATE TABLE sf_forgotten_tombstones (
  tombstone_id TEXT PRIMARY KEY NOT NULL,
  source_node_id TEXT REFERENCES sf_truth_nodes(node_id),
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  normalized_sha256 TEXT NOT NULL CHECK (length(normalized_sha256) = 64),
  simhash TEXT NOT NULL CHECK (length(simhash) = 16 AND simhash NOT GLOB '*[^0-9a-f]*'),
  reason TEXT,
  forgotten_by TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  lifted_at TEXT,
  lifted_by TEXT,
  lift_reason TEXT,
  created_at TEXT NOT NULL,
  CHECK ((lifted_at IS NULL AND lifted_by IS NULL AND lift_reason IS NULL)
      OR (lifted_at IS NOT NULL AND lifted_by IS NOT NULL AND lift_reason IS NOT NULL))
);
CREATE INDEX idx_sf_forgotten_normalized ON sf_forgotten_tombstones(normalized_sha256);
CREATE INDEX idx_sf_forgotten_exact ON sf_forgotten_tombstones(content_sha256) WHERE lifted_at IS NULL;
-- At most three changed bits leave at least one of four 16-bit bands intact.
CREATE INDEX idx_sf_forgotten_band1 ON sf_forgotten_tombstones(substr(simhash,1,4)) WHERE lifted_at IS NULL;
CREATE INDEX idx_sf_forgotten_band2 ON sf_forgotten_tombstones(substr(simhash,5,4)) WHERE lifted_at IS NULL;
CREATE INDEX idx_sf_forgotten_band3 ON sf_forgotten_tombstones(substr(simhash,9,4)) WHERE lifted_at IS NULL;
CREATE INDEX idx_sf_forgotten_band4 ON sf_forgotten_tombstones(substr(simhash,13,4)) WHERE lifted_at IS NULL;