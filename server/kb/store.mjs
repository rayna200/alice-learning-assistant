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
              m.status, m.trust_tier, m.error_code, m.error_message, m.created_at, m.updated_at,
              r.id AS ingest_run_id, r.status AS ingest_status, r.stage AS ingest_stage,
              r.progress_json AS ingest_progress_json,
              r.error_code AS ingest_error_code, r.error_message AS ingest_error_message
       FROM materials m
       LEFT JOIN ingest_runs r ON r.id = (
         SELECT id FROM ingest_runs WHERE material_id = m.id ORDER BY created_at DESC LIMIT 1
       )
       ORDER BY m.created_at DESC`,
    )
    .all();
  return rows.map((row) => ({
    ...row,
    ingest_progress: row.ingest_progress_json ? safeJson(row.ingest_progress_json, {}) : null,
    ingest_progress_json: undefined,
  }));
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
}) {
  const normalizedFormat = format === 'htm' ? 'html' : format;
  return withTransaction(db, () => {
    const existing = getMaterialByHash(db, contentHash);
    if (existing) return { duplicate: true, material: existing, snapshotId: null, run: null };

    const ts = nowIso();
    db.prepare(
      `INSERT OR IGNORE INTO artifacts (hash, path, mime, bytes, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(contentHash, storedPath, mimeFor(normalizedFormat), sizeBytes, ts);

    db.prepare(
      `INSERT INTO materials
       (id, kind, source_id, title, filename, canonical_url, format, size_bytes, text_chars,
        content_hash, status, trust_tier, published_at, fetched_at, expires_at, pinned, promoted,
        last_verified_at, reviewed_at, review_note, error_code, error_message, created_at, updated_at)
       VALUES (?, 'base', NULL, ?, ?, NULL, ?, ?, ?, ?, 'pending', 'T0', NULL, ?, NULL, 0, 0,
               NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    ).run(id, title, filename, normalizedFormat, sizeBytes, textChars, contentHash, ts, ts, ts);

    const snapshotId = `snap_${randomUUID()}`;
    db.prepare(
      `INSERT INTO snapshots
       (id, material_id, artifact_hash, content_hash, source_url, http_headers_json,
        version_no, supersedes_id, is_current, http_status, etag, last_modified,
        content_type, encoding, published_at, fetched_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, 1, NULL, 1, NULL, NULL, NULL, ?, 'utf-8', NULL, ?, ?)`,
    ).run(snapshotId, id, contentHash, contentHash, mimeFor(normalizedFormat), ts, ts);

    const run = normalizedFormat === 'md'
      ? createIngestRun(db, { materialId: id, snapshotId, kind: 'initial' })
      : null;
    return { duplicate: false, material: getMaterial(db, id), snapshotId, run };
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
