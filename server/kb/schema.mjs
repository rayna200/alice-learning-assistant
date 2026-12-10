import { randomUUID } from 'node:crypto';

export const KB_SCHEMA_VERSION = 3;

function materialsTableSql(name = 'materials') {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('base','hotspot')),
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  collection_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  filename TEXT,
  canonical_url TEXT,
  format TEXT NOT NULL CHECK (format IN ('pdf','md','txt','html','pptx')),
  size_bytes INTEGER,
  text_chars INTEGER,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending','ready','failed',
    'candidate','active','expired','rejected'
  )),
  role TEXT NOT NULL DEFAULT 'course' CHECK (role IN ('course','reference','artifact')),
  trust_tier TEXT NOT NULL DEFAULT 'T0' CHECK (trust_tier IN ('T0','T1','T2','T3')),
  published_at TEXT,
  fetched_at TEXT,
  expires_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  promoted INTEGER NOT NULL DEFAULT 0,
  last_verified_at TEXT,
  reviewed_at TEXT,
  review_note TEXT,
  error_code TEXT,
  error_message TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (kind = 'base' AND status IN ('pending','ready','failed') AND trust_tier = 'T0')
    OR
    (kind = 'hotspot' AND status IN ('candidate','active','expired','rejected','failed')
     AND trust_tier IN ('T1','T2','T3'))
  )
);`;
}

const KB_SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rss','api','html','manual')),
  url TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('T1','T2','T3')),
  language TEXT NOT NULL DEFAULT 'zh',
  topics_json TEXT NOT NULL DEFAULT '[]',
  fetch_interval_minutes INTEGER NOT NULL DEFAULT 360,
  daily_cap INTEGER NOT NULL DEFAULT 10,
  enabled INTEGER NOT NULL DEFAULT 0,
  license TEXT,
  robots_allowed INTEGER,
  robots_note TEXT,
  terms_note TEXT,
  last_checked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_folder TEXT,
  kind TEXT NOT NULL DEFAULT 'base' CHECK (kind IN ('base','hotspot')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_collections_folder
  ON collections(source_folder) WHERE source_folder IS NOT NULL;

CREATE TABLE IF NOT EXISTS artifacts (
  hash TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  mime TEXT,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

${materialsTableSql('materials')}
CREATE UNIQUE INDEX IF NOT EXISTS ux_materials_hash ON materials(content_hash);
CREATE INDEX IF NOT EXISTS ix_materials_kind_status ON materials(kind, status);
CREATE INDEX IF NOT EXISTS ix_materials_expires ON materials(expires_at);

CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  artifact_hash TEXT NOT NULL REFERENCES artifacts(hash) ON DELETE RESTRICT,
  content_hash TEXT NOT NULL,
  source_url TEXT,
  http_headers_json TEXT,
  version_no INTEGER NOT NULL,
  supersedes_id TEXT REFERENCES snapshots(id),
  is_current INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  etag TEXT,
  last_modified TEXT,
  content_type TEXT,
  encoding TEXT,
  published_at TEXT,
  fetched_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (material_id, content_hash),
  UNIQUE (material_id, version_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshots_current
  ON snapshots(material_id) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE RESTRICT,
  supersedes_id TEXT REFERENCES document_versions(id),
  version_no INTEGER NOT NULL,
  normalized_text TEXT NOT NULL,
  normalized_text_hash TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('building','ready','failed','superseded')),
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (material_id, version_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_document_versions_current
  ON document_versions(material_id) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_override TEXT,
  heading_path TEXT NOT NULL,
  heading_source TEXT NOT NULL CHECK (heading_source IN ('outline','font','numbering','filename','paragraph','manual')),
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (document_version_id, ordinal)
);
CREATE INDEX IF NOT EXISTS ix_chapters_version ON chapters(document_version_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_chapters_material ON chapters(material_id, document_version_id);

CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  parent_section_id TEXT REFERENCES sections(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  title_override TEXT,
  heading_path TEXT NOT NULL,
  heading_source TEXT NOT NULL CHECK (heading_source IN ('outline','font','numbering','paragraph','manual')),
  extraction_quality TEXT NOT NULL DEFAULT 'normal' CHECK (extraction_quality IN ('normal','degraded')),
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  text_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (chapter_id, ordinal)
);
CREATE INDEX IF NOT EXISTS ix_sections_chapter ON sections(chapter_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_sections_version ON sections(document_version_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_sections_parent ON sections(parent_section_id);
CREATE INDEX IF NOT EXISTS ix_sections_status ON sections(status);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  char_start INTEGER NOT NULL,
  char_end INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding_text TEXT NOT NULL,
  terms TEXT NOT NULL DEFAULT '',
  token_count INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  chunker_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  lexical_version TEXT NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE (section_id, ordinal),
  UNIQUE (content_hash)
);
CREATE INDEX IF NOT EXISTS ix_chunks_section ON chunks(section_id, ordinal);
CREATE INDEX IF NOT EXISTS ix_chunks_version ON chunks(document_version_id, ordinal);

CREATE TABLE IF NOT EXISTS chunk_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  to_chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('next','prev','same_section','part_of_table','citation')),
  created_at TEXT NOT NULL,
  UNIQUE (from_chunk_id, to_chunk_id, relation)
);
CREATE INDEX IF NOT EXISTS ix_chunk_edges_from ON chunk_edges(from_chunk_id);
CREATE INDEX IF NOT EXISTS ix_chunk_edges_to ON chunk_edges(to_chunk_id);

CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source_text_hash TEXT NOT NULL,
  normalized INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chunk_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_chunk_embeddings_model ON chunk_embeddings(model, dim, status);

CREATE TABLE IF NOT EXISTS section_embeddings (
  section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mean_child','section_text')),
  source_text_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (section_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_section_embeddings_model ON section_embeddings(model, dim, status);

CREATE TABLE IF NOT EXISTS chapter_embeddings (
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  embedding_version TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('mean_section','chapter_text')),
  source_text_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stale')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chapter_id, embedding_version)
);
CREATE INDEX IF NOT EXISTS ix_chapter_embeddings_model ON chapter_embeddings(model, dim, status);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  chunk_id UNINDEXED,
  terms,
  tokenize = 'unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunk_fts_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunk_fts(chunk_id, terms) VALUES (new.id, new.terms);
END;
CREATE TRIGGER IF NOT EXISTS chunk_fts_ad AFTER DELETE ON chunks BEGIN
  DELETE FROM chunk_fts WHERE chunk_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS chunk_fts_au AFTER UPDATE OF terms ON chunks BEGIN
  UPDATE chunk_fts SET terms = new.terms WHERE chunk_id = old.id;
END;

CREATE TABLE IF NOT EXISTS ingest_runs (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  snapshot_id TEXT REFERENCES snapshots(id),
  document_version_id TEXT REFERENCES document_versions(id),
  kind TEXT NOT NULL CHECK (kind IN ('initial','reingest','hotspot','rechunk','reembed','reindex','rebuild')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','ready','failed','canceled')),
  stage TEXT NOT NULL DEFAULT 'queued',
  progress_json TEXT NOT NULL DEFAULT '{}',
  stats_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  error_message TEXT,
  retry_of TEXT REFERENCES ingest_runs(id),
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ingest_runs_material ON ingest_runs(material_id, created_at);

CREATE TABLE IF NOT EXISTS ingest_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES ingest_runs(id) ON DELETE CASCADE,
  stage TEXT,
  event TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ingest_events_run ON ingest_events(run_id, created_at);

CREATE TABLE IF NOT EXISTS index_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node_mappings (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
  material_id TEXT REFERENCES materials(id) ON DELETE SET NULL,
  heading_snapshot TEXT NOT NULL,
  score REAL NOT NULL,
  margin REAL,
  confidence REAL,
  source TEXT NOT NULL CHECK (source IN ('auto','manual','import')),
  status TEXT NOT NULL CHECK (status IN ('candidate','auto','confirmed','rejected','stale')),
  stale_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  calibrated_at TEXT,
  labels_hash TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_node_mappings_active
  ON node_mappings(node_id, section_id)
  WHERE section_id IS NOT NULL AND status IN ('candidate','auto','confirmed');
CREATE INDEX IF NOT EXISTS ix_node_mappings_node ON node_mappings(node_id, status);

CREATE TABLE IF NOT EXISTS review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT,
  reason TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_review_events_entity ON review_events(entity_type, entity_id, created_at);

CREATE TABLE IF NOT EXISTS node_state (
  node_id TEXT PRIMARY KEY,
  material_chunks_json TEXT NOT NULL DEFAULT '[]',
  mastery INTEGER NOT NULL DEFAULT 0 CHECK (mastery BETWEEN 0 AND 5),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mastery_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  mastery INTEGER NOT NULL CHECK (mastery BETWEEN 0 AND 5),
  source TEXT NOT NULL CHECK (source IN ('user','import')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calibrations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('retrieval','mapping')),
  payload_json TEXT NOT NULL,
  labels_hash TEXT NOT NULL,
  calibrated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_gaps (
  id TEXT PRIMARY KEY,
  query TEXT NOT NULL,
  node_id TEXT,
  coverage TEXT NOT NULL CHECK (coverage IN ('partial','zero')),
  created_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_knowledge_gaps_processed ON knowledge_gaps(processed_at, created_at);

CREATE VIEW IF NOT EXISTS child_unit AS
SELECT
  c.id AS chunk_id,
  s.id AS parent_id,
  s.id AS section_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.id AS chapter_id,
  c.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  s.heading_path,
  c.ordinal AS ordinal_in_parent,
  c.char_start, c.char_end,
  c.text AS display_text,
  c.embedding_text,
  c.token_count,
  c.page_start, c.page_end,
  c.chunker_version, c.normalization_version,
  s.status AS section_status,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM chunks c
JOIN sections s ON s.id = c.section_id
JOIN chapters ch ON ch.id = s.chapter_id
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = c.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;

CREATE VIEW IF NOT EXISTS parent_unit AS
SELECT
  s.id AS parent_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.id AS chapter_id,
  s.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  s.parent_section_id,
  s.depth,
  s.heading_path,
  substr(dv.normalized_text, s.char_start + 1, s.char_end - s.char_start) AS display_text,
  s.char_start, s.char_end,
  s.token_count,
  s.version,
  s.status AS section_status,
  (SELECT COUNT(*) FROM chunks c WHERE c.section_id = s.id) AS child_count,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM sections s
JOIN chapters ch ON ch.id = s.chapter_id
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = s.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;

CREATE VIEW IF NOT EXISTS chapter_unit AS
SELECT
  ch.id AS chapter_id,
  ch.id AS root_id,
  m.id AS document_id,
  m.kind AS document_kind,
  m.source_id,
  m.canonical_url,
  src.name AS publisher,
  ch.document_version_id,
  dv.version_no AS document_version_no,
  dv.is_current AS version_is_current,
  dv.status AS version_status,
  ch.material_id,
  ch.heading_path,
  substr(dv.normalized_text, ch.char_start + 1, ch.char_end - ch.char_start) AS display_text,
  ch.char_start, ch.char_end,
  ch.token_count,
  (SELECT COUNT(*) FROM sections s WHERE s.chapter_id = ch.id) AS section_count,
  m.status AS material_status,
  m.trust_tier, m.published_at, m.fetched_at, m.expires_at
FROM chapters ch
JOIN materials m ON m.id = ch.material_id
JOIN document_versions dv ON dv.id = ch.document_version_id
LEFT JOIN sources src ON src.id = m.source_id;
`;

function now() {
  return new Date().toISOString();
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

function mimeFor(format) {
  return (
    {
      md: 'text/markdown',
      txt: 'text/plain',
      html: 'text/html',
      pdf: 'application/pdf',
    }[format] ?? 'application/octet-stream'
  );
}

function migrateMaterialsV0(db) {
  const columns = columnNames(db, 'materials');
  if (columns.includes('kind')) return;
  const count = db.prepare('SELECT COUNT(*) AS n FROM materials').get().n;
  if (count === 0) {
    db.exec('DROP TABLE materials;');
    return;
  }

  db.exec('ALTER TABLE materials RENAME TO materials_v0;');
  db.exec(KB_SCHEMA);

  const rows = db.prepare('SELECT * FROM materials_v0 ORDER BY created_at ASC').all();
  const insertArtifact = db.prepare(
    `INSERT OR IGNORE INTO artifacts (hash, path, mime, bytes, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertMaterial = db.prepare(
    `INSERT INTO materials
     (id, kind, source_id, title, filename, canonical_url, format, size_bytes, text_chars,
      content_hash, status, trust_tier, published_at, fetched_at, expires_at, pinned, promoted,
      created_at, updated_at)
     VALUES (?, 'base', NULL, ?, ?, NULL, ?, ?, ?, ?, ?, 'T0', NULL, ?, NULL, 0, 0, ?, ?)`,
  );
  const insertSnapshot = db.prepare(
    `INSERT INTO snapshots
     (id, material_id, artifact_hash, content_hash, source_url, http_headers_json,
      version_no, supersedes_id, is_current, http_status, etag, last_modified,
      content_type, encoding, published_at, fetched_at, created_at)
     VALUES (?, ?, ?, ?, NULL, NULL, 1, NULL, 1, NULL, NULL, NULL, ?, 'utf-8', NULL, ?, ?)`,
  );
  const insertRun = db.prepare(
    `INSERT INTO ingest_runs
     (id, material_id, snapshot_id, document_version_id, kind, status, stage,
      progress_json, stats_json, error_code, error_message, retry_of, started_at, ended_at, created_at)
     VALUES (?, ?, ?, NULL, 'initial', 'queued', 'queued', '{}', '{}', NULL, NULL, NULL, NULL, NULL, ?)`,
  );

  for (const row of rows) {
    const format = row.format === 'htm' ? 'html' : row.format;
    const status = row.status === 'ready' ? 'pending' : row.status;
    const fetchedAt = row.created_at;
    insertArtifact.run(row.content_hash, row.stored_path, mimeFor(format), row.size_bytes, fetchedAt);
    insertMaterial.run(
      row.id,
      row.title,
      row.filename,
      format,
      row.size_bytes,
      row.text_chars,
      row.content_hash,
      status,
      fetchedAt,
      row.created_at,
      row.created_at,
    );
    const snapshotId = `snap_${randomUUID()}`;
    insertSnapshot.run(
      snapshotId,
      row.id,
      row.content_hash,
      row.content_hash,
      mimeFor(format),
      fetchedAt,
      fetchedAt,
    );
    if (format === 'md') {
      insertRun.run(`run_${randomUUID()}`, row.id, snapshotId, fetchedAt);
    }
  }

  db.exec('DROP TABLE materials_v0;');
}

function migrateMaterialsV2(db) {
  if (!tableExists(db, 'materials')) return;
  const columns = new Set(columnNames(db, 'materials'));
  const sql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'materials'")
    .get()?.sql ?? '';
  if (columns.has('collection_id') && sql.includes("'pptx'")) return;

  const newColumns = [
    'id', 'kind', 'source_id', 'collection_id', 'title', 'filename', 'canonical_url',
    'format', 'size_bytes', 'text_chars', 'content_hash', 'status', 'trust_tier',
    'published_at', 'fetched_at', 'expires_at', 'pinned', 'promoted', 'last_verified_at',
    'reviewed_at', 'review_note', 'error_code', 'error_message', 'created_at', 'updated_at',
  ];
  const selectList = newColumns
    .map((column) => (columns.has(column) ? column : 'NULL'))
    .join(', ');

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.exec('DROP VIEW IF EXISTS child_unit;');
    db.exec('DROP VIEW IF EXISTS parent_unit;');
    db.exec('DROP VIEW IF EXISTS chapter_unit;');
    db.exec('DROP TABLE IF EXISTS materials_v2_new;');
    db.exec(materialsTableSql('materials_v2_new'));
    db.prepare(
      `INSERT INTO materials_v2_new (${newColumns.join(', ')})
       SELECT ${selectList} FROM materials`,
    ).run();
    db.exec('DROP TABLE materials;');
    db.exec('ALTER TABLE materials_v2_new RENAME TO materials;');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_materials_hash ON materials(content_hash);');
    db.exec('CREATE INDEX IF NOT EXISTS ix_materials_kind_status ON materials(kind, status);');
    db.exec('CREATE INDEX IF NOT EXISTS ix_materials_expires ON materials(expires_at);');
    db.exec('CREATE INDEX IF NOT EXISTS ix_materials_collection ON materials(collection_id);');
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      throw new Error(`FK_VIOLATION ${JSON.stringify(violations.slice(0, 3))}`);
    }
    db.exec('COMMIT;');
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function backfillCollections(db) {
  const rows = db
    .prepare('SELECT id, title, filename FROM materials WHERE collection_id IS NULL')
    .all();
  if (rows.length === 0) return;
  const insert = db.prepare(
    `INSERT INTO collections (id, title, source_folder, kind, created_at, updated_at)
     VALUES (?, ?, NULL, 'base', ?, ?)`,
  );
  const update = db.prepare('UPDATE materials SET collection_id = ? WHERE id = ?');
  for (const row of rows) {
    const ts = now();
    const collectionId = `col_${randomUUID()}`;
    insert.run(collectionId, row.title || row.filename || '未命名章', ts, ts);
    update.run(collectionId, row.id);
  }
}

function ensureMaterialColumns(db) {
  if (!tableExists(db, 'materials')) return;
  const columns = new Set(columnNames(db, 'materials'));
  if (!columns.has('role')) {
    db.exec(
      "ALTER TABLE materials ADD COLUMN role TEXT NOT NULL DEFAULT 'course' CHECK (role IN ('course','reference','artifact'));",
    );
  }
  if (!columns.has('deleted_at')) {
    db.exec('ALTER TABLE materials ADD COLUMN deleted_at TEXT;');
  }
}

function migrateLegacyKbTables(db) {
  if (!tableExists(db, 'chapters')) return;
  const columns = columnNames(db, 'chapters');
  if (columns.includes('document_version_id')) return;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('DROP TABLE IF EXISTS chunk_embeddings;');
    db.exec('DROP TABLE IF EXISTS chunks;');
    db.exec('DROP TABLE IF EXISTS sections;');
    db.exec('DROP TABLE IF EXISTS chapters;');
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

export function migrateKb(db) {
  migrateLegacyKbTables(db);
  const hasOldMaterials = tableExists(db, 'materials');
  if (hasOldMaterials) {
    const columns = columnNames(db, 'materials');
    if (!columns.includes('kind')) {
      migrateMaterialsV0(db);
    }
  }
  db.exec(KB_SCHEMA);
  migrateMaterialsV2(db);
  db.exec(KB_SCHEMA);
  ensureMaterialColumns(db);
  backfillCollections(db);
  db.exec('CREATE INDEX IF NOT EXISTS ix_materials_collection ON materials(collection_id);');
  db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(
    KB_SCHEMA_VERSION,
    now(),
  );
}

export { KB_SCHEMA };
