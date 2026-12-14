import { randomUUID } from 'node:crypto';
import { nowIso, safeJson } from './util.mjs';

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}

export function mimeFor(format) {
  return (
    {
      md: 'text/markdown',
      txt: 'text/plain',
      html: 'text/html',
      pdf: 'application/pdf',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    }[format] ?? 'application/octet-stream'
  );
}

export function getMaterialByHash(db, hash) {
  return db.prepare('SELECT * FROM materials WHERE content_hash = ?').get(hash);
}

export function getMaterial(db, id) {
  return db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
}

export function listMaterials(db) {
  const rows = db
    .prepare(
      `SELECT m.id, m.kind, m.title, m.filename, m.format, m.size_bytes, m.text_chars,
              m.status, m.role, m.trust_tier, m.error_code, m.error_message, m.created_at, m.updated_at,
              col.id AS collection_id, col.title AS collection_title,
              col.source_folder AS collection_source_folder,
              r.id AS ingest_run_id, r.status AS ingest_status, r.stage AS ingest_stage,
              r.progress_json AS ingest_progress_json,
              r.error_code AS ingest_error_code, r.error_message AS ingest_error_message,
              (SELECT dv.version_no FROM document_versions dv
               WHERE dv.material_id = m.id AND dv.is_current = 1 LIMIT 1) AS version_no,
              (SELECT COUNT(*) FROM chunks c
               JOIN sections s ON s.id = c.section_id
               JOIN chapters ch ON ch.id = s.chapter_id
               JOIN document_versions dv ON dv.id = ch.document_version_id
               WHERE ch.material_id = m.id AND dv.is_current = 1) AS chunk_count
       FROM materials m
       LEFT JOIN collections col ON col.id = m.collection_id
       LEFT JOIN ingest_runs r ON r.id = (
         SELECT id FROM ingest_runs WHERE material_id = m.id ORDER BY created_at DESC LIMIT 1
       )
       WHERE m.deleted_at IS NULL
       ORDER BY col.title ASC, m.created_at DESC`,
    )
    .all();
  return rows.map((row) => ({
    ...row,
    ingest_progress: row.ingest_progress_json ? safeJson(row.ingest_progress_json, {}) : null,
    ingest_progress_json: undefined,
  }));
}

export function softDeleteMaterial(db, materialId) {
  const ts = nowIso();
  db.prepare(
    'UPDATE materials SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
  ).run(ts, ts, materialId);
  return getMaterial(db, materialId);
}

export function restoreMaterial(db, materialId) {
  db.prepare('UPDATE materials SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(
    nowIso(),
    materialId,
  );
  return getMaterial(db, materialId);
}

export function setMaterialRole(db, materialId, role) {
  db.prepare('UPDATE materials SET role = ?, updated_at = ? WHERE id = ?').run(
    role,
    nowIso(),
    materialId,
  );
  return getMaterial(db, materialId);
}

export function reingestMaterial(db, materialId) {
  const material = getMaterial(db, materialId);
  if (!material) throw new Error('MATERIAL_NOT_FOUND');
  if (material.deleted_at) throw new Error('MATERIAL_DELETED');
  const snapshot = db
    .prepare(
      `SELECT id FROM snapshots
       WHERE material_id = ? AND is_current = 1
       ORDER BY version_no DESC LIMIT 1`,
    )
    .get(materialId);
  if (!snapshot) throw new Error('SNAPSHOT_NOT_FOUND');
  const previous = db
    .prepare('SELECT id FROM ingest_runs WHERE material_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(materialId);
  if (material.status === 'failed') {
    db.prepare(
      `UPDATE materials
       SET status = 'pending', error_code = NULL, error_message = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(nowIso(), materialId);
  }
  return createIngestRun(db, {
    materialId,
    snapshotId: snapshot.id,
    kind: 'reingest',
    retryOf: previous?.id ?? null,
  });
}

export function findOrCreateCollection(db, { title, sourceFolder = null }) {
  const normalizedTitle = String(title || '').trim() || '未命名章';
  const normalizedFolder = sourceFolder ? String(sourceFolder).trim() : null;
  if (normalizedFolder) {
    const existing = db
      .prepare('SELECT * FROM collections WHERE source_folder = ?')
      .get(normalizedFolder);
    if (existing) return existing;
  } else {
    const existing = db
      .prepare('SELECT * FROM collections WHERE title = ? AND source_folder IS NULL')
      .get(normalizedTitle);
    if (existing) return existing;
  }
  const id = `col_${randomUUID()}`;
  const ts = nowIso();
  db.prepare(
    `INSERT INTO collections (id, title, source_folder, kind, created_at, updated_at)
     VALUES (?, ?, ?, 'base', ?, ?)`,
  ).run(id, normalizedTitle, normalizedFolder, ts, ts);
  return db.prepare('SELECT * FROM collections WHERE id = ?').get(id);
}

export function createUploadedMaterial(db, {
  id,
  title,
  filename,
  format,
  sizeBytes,
  textChars = null,
  contentHash,
  storedPath,
  collectionTitle = null,
  collectionFolder = null,
}) {
  const normalizedFormat = format === 'htm' ? 'html' : format;
  return withTransaction(db, () => {
    const existing = getMaterialByHash(db, contentHash);
    if (existing) return { duplicate: true, material: existing, snapshotId: null, run: null };

    const ts = nowIso();
    const collection = findOrCreateCollection(db, {
      title: collectionTitle || title,
      sourceFolder: collectionFolder,
    });
    db.prepare(
      `INSERT OR IGNORE INTO artifacts (hash, path, mime, bytes, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(contentHash, storedPath, mimeFor(normalizedFormat), sizeBytes, ts);

    db.prepare(
      `INSERT INTO materials
       (id, kind, source_id, collection_id, title, filename, canonical_url, format, size_bytes, text_chars,
        content_hash, status, trust_tier, published_at, fetched_at, expires_at, pinned, promoted,
        last_verified_at, reviewed_at, review_note, error_code, error_message, created_at, updated_at)
       VALUES (?, 'base', NULL, ?, ?, ?, NULL, ?, ?, ?, ?, 'pending', 'T0', NULL, ?, NULL, 0, 0,
               NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    ).run(
      id,
      collection.id,
      title,
      filename,
      normalizedFormat,
      sizeBytes,
      textChars,
      contentHash,
      ts,
      ts,
      ts,
    );

    const snapshotId = `snap_${randomUUID()}`;
    db.prepare(
      `INSERT INTO snapshots
       (id, material_id, artifact_hash, content_hash, source_url, http_headers_json,
        version_no, supersedes_id, is_current, http_status, etag, last_modified,
        content_type, encoding, published_at, fetched_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 1, NULL, 1, NULL, NULL, NULL, ?, 'utf-8', NULL, ?, ?)`,
    ).run(snapshotId, id, contentHash, contentHash, mimeFor(normalizedFormat), ts, ts);

    const supported = ['md', 'html', 'txt', 'pptx', 'pdf'].includes(normalizedFormat);
    const run = supported
      ? createIngestRun(db, { materialId: id, snapshotId, kind: 'initial' })
      : null;
    return { duplicate: false, material: getMaterial(db, id), snapshotId, run, collection };
  });
}

export function createIngestRun(db, { materialId, snapshotId, kind = 'initial', retryOf = null }) {
  const id = `run_${randomUUID()}`;
  const ts = nowIso();
  db.prepare(
    `INSERT INTO ingest_runs
     (id, material_id, snapshot_id, document_version_id, kind, status, stage,
      progress_json, stats_json, error_code, error_message, retry_of, started_at, ended_at, created_at)
     VALUES (?, ?, ?, NULL, ?, 'queued', 'queued', '{}', '{}', NULL, NULL, ?, NULL, NULL, ?)`,
  ).run(id, materialId, snapshotId, kind, retryOf, ts);
  addIngestEvent(db, { runId: id, stage: 'queued', event: 'run_created', payload: { kind } });
  return { id, materialId, snapshotId, kind, status: 'queued', stage: 'queued' };
}

export function requeueRunningRuns(db) {
  db.prepare(
    `UPDATE ingest_runs
     SET status = 'queued', stage = 'queued', started_at = NULL
     WHERE status = 'running'`,
  ).run();
}

export function claimNextIngestRun(db) {
  const run = db
    .prepare(
      `SELECT * FROM ingest_runs
       WHERE status = 'queued'
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .get();
  if (!run) return null;
  const ts = nowIso();
  db.prepare(
    `UPDATE ingest_runs
     SET status = 'running', stage = 'extract', started_at = ?, progress_json = ?
     WHERE id = ? AND status = 'queued'`,
  ).run(ts, JSON.stringify({ stage: 'extract', processed: 0, total: null }), run.id);
  addIngestEvent(db, { runId: run.id, stage: 'extract', event: 'run_started' });
  return { ...run, status: 'running', stage: 'extract', started_at: ts };
}

export function updateRunProgress(db, runId, stage, progress = {}) {
  db.prepare(
    `UPDATE ingest_runs SET stage = ?, progress_json = ? WHERE id = ?`,
  ).run(stage, JSON.stringify({ stage, ...progress }), runId);
  addIngestEvent(db, { runId, stage, event: 'progress', payload: progress });
}

export function completeIngestRun(db, runId, { documentVersionId, stats = {} }) {
  const ts = nowIso();
  db.prepare(
    `UPDATE ingest_runs
     SET status = 'ready', stage = 'done', document_version_id = ?, stats_json = ?,
         progress_json = ?, ended_at = ?
     WHERE id = ?`,
  ).run(
    documentVersionId,
    JSON.stringify(stats),
    JSON.stringify({ stage: 'done', processed: 1, total: 1 }),
    ts,
    runId,
  );
  addIngestEvent(db, { runId, stage: 'done', event: 'run_ready', payload: stats });
}

export function failIngestRun(db, runId, error) {
  const ts = nowIso();
  const code = error?.code || 'INGEST_FAILED';
  const message = error?.message || String(error);
  const run = db.prepare('SELECT material_id FROM ingest_runs WHERE id = ?').get(runId);
  db.prepare(
    `UPDATE ingest_runs
     SET status = 'failed', stage = 'failed', error_code = ?, error_message = ?, ended_at = ?,
         progress_json = ?
     WHERE id = ?`,
  ).run(code, message, ts, JSON.stringify({ stage: 'failed' }), runId);
  if (run?.material_id) {
    db.prepare(
      `UPDATE materials
       SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ?`,
    ).run(code, message, ts, run.material_id);
  }
  addIngestEvent(db, { runId, stage: 'failed', event: 'run_failed', payload: { code, message } });
}

export function setMaterialReady(db, materialId, { textChars }) {
  db.prepare(
    `UPDATE materials
     SET status = 'ready', text_chars = COALESCE(?, text_chars), error_code = NULL,
         error_message = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(textChars ?? null, nowIso(), materialId);
}

export function addIngestEvent(db, { runId, stage = null, event, payload = {} }) {
  db.prepare(
    `INSERT INTO ingest_events (run_id, stage, event, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(runId, stage, event, JSON.stringify(payload), nowIso());
}

export function getIngestRun(db, runId) {
  const row = db.prepare('SELECT * FROM ingest_runs WHERE id = ?').get(runId);
  if (!row) return null;
  return {
    ...row,
    progress: safeJson(row.progress_json, {}),
    stats: safeJson(row.stats_json, {}),
  };
}

export function getMaterialTree(db, materialId) {
  const material = getMaterial(db, materialId);
  if (!material) return null;
  const version = db
    .prepare('SELECT * FROM document_versions WHERE material_id = ? AND is_current = 1')
    .get(materialId);
  if (!version) return { material, version: null, chapters: [] };

  const chapters = db
    .prepare(
      `SELECT * FROM chapters WHERE document_version_id = ? ORDER BY ordinal ASC`,
    )
    .all(version.id);
  const sectionStmt = db.prepare(
    `SELECT s.*,
            substr(dv.normalized_text, s.char_start + 1, s.char_end - s.char_start) AS display_text,
            (SELECT COUNT(*) FROM chunks c WHERE c.section_id = s.id) AS chunk_count
     FROM sections s
     JOIN document_versions dv ON dv.id = s.document_version_id
     WHERE s.chapter_id = ?
     ORDER BY s.ordinal ASC`,
  );
  return {
    material,
    version: {
      id: version.id,
      version_no: version.version_no,
      status: version.status,
      is_current: Boolean(version.is_current),
      normalized_text_chars: version.normalized_text.length,
      created_at: version.created_at,
    },
    chapters: chapters.map((chapter) => ({
      ...chapter,
      sections: sectionStmt.all(chapter.id),
    })),
  };
}

export function getLibraryTree(db) {
  const collections = db
    .prepare('SELECT * FROM collections ORDER BY title ASC, created_at ASC')
    .all();
  const documentsStmt = db.prepare(
    `SELECT m.id, m.title, m.filename, m.format, m.status, m.role, m.size_bytes, m.text_chars,
            m.error_message, m.created_at,
            (SELECT COUNT(*) FROM chapters ch
             JOIN document_versions dv ON dv.id = ch.document_version_id
             WHERE ch.material_id = m.id AND dv.is_current = 1) AS chapter_count,
            (SELECT COUNT(*) FROM sections s
             JOIN chapters ch ON ch.id = s.chapter_id
             JOIN document_versions dv ON dv.id = ch.document_version_id
             WHERE ch.material_id = m.id AND dv.is_current = 1) AS section_count,
            (SELECT COUNT(*) FROM chunks c
             JOIN sections s ON s.id = c.section_id
             JOIN chapters ch ON ch.id = s.chapter_id
             JOIN document_versions dv ON dv.id = ch.document_version_id
             WHERE ch.material_id = m.id AND dv.is_current = 1) AS chunk_count
     FROM materials m
     WHERE m.collection_id = ? AND m.deleted_at IS NULL
     ORDER BY m.created_at ASC`,
  );
  const result = collections.map((collection) => ({
    ...collection,
    documents: documentsStmt.all(collection.id),
  }));
  const ungrouped = db
    .prepare(
      `SELECT m.id, m.title, m.filename, m.format, m.status, m.role, m.size_bytes, m.created_at
       FROM materials m
       WHERE m.collection_id IS NULL AND m.deleted_at IS NULL
       ORDER BY m.created_at ASC`,
    )
    .all();
  if (ungrouped.length > 0) {
    result.push({
      id: '__unfiled__',
      title: '未分章',
      source_folder: null,
      kind: 'base',
      documents: ungrouped,
    });
  }
  return result;
}

export function setIndexState(db, key, value) {
  db.prepare(
    `INSERT INTO index_state (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), nowIso());
}

export function getIndexState(db, key) {
  const row = db.prepare('SELECT value_json FROM index_state WHERE key = ?').get(key);
  return row ? safeJson(row.value_json, null) : null;
}
