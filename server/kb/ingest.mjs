import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildMarkdownStructure, normalizeMarkdown, parseMarkdownBlocks } from './markdown.mjs';
import { extractDocument } from './extract.mjs';
import { chunkDocument } from './chunk.mjs';
import {
  CHUNKER_VERSION,
  LEXICAL_VERSION,
  NORMALIZATION_VERSION,
  nowIso,
  sha256Hex,
  shortHash,
} from './tokens.mjs';
import { meanVectors, vectorToBuffer } from './embed.mjs';
import {
  addIngestEvent,
  claimNextIngestRun,
  completeIngestRun,
  failIngestRun,
  getIngestRun,
  requeueRunningRuns,
  setIndexState,
  setMaterialReady,
  updateRunProgress,
  withTransaction,
} from './store.mjs';

const EMBED_BATCH_SIZE = 8;

function kbError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function getSnapshot(db, materialId) {
  return db
    .prepare(
      `SELECT * FROM snapshots
       WHERE material_id = ? AND is_current = 1
       ORDER BY version_no DESC LIMIT 1`,
    )
    .get(materialId);
}

export async function processIngestRun(db, run, provider) {
  const started = performance.now();
  try {
    const material = db.prepare('SELECT * FROM materials WHERE id = ?').get(run.material_id);
    if (!material) throw kbError('MATERIAL_NOT_FOUND');
    if (!['md', 'html', 'txt', 'pptx', 'pdf'].includes(material.format)) {
      throw kbError('FORMAT_NOT_IMPLEMENTED', `format ${material.format}`);
    }
    const snapshot = getSnapshot(db, material.id);
    if (!snapshot) throw kbError('SNAPSHOT_NOT_FOUND');
    const artifact = db.prepare('SELECT * FROM artifacts WHERE hash = ?').get(snapshot.artifact_hash);
    if (!artifact) throw kbError('ARTIFACT_MISSING');

    updateRunProgress(db, run.id, 'extract', { processed: 0 });
    const buffer = await readFile(resolve(artifact.path));
    const extracted = await extractDocument({
      format: material.format,
      buffer,
      filename: material.filename,
    });
    const normalizedText = normalizeMarkdown(extracted.markdown);
    if (!normalizedText.trim()) throw kbError('EXTRACT_EMPTY');
    addIngestEvent(db, {
      runId: run.id,
      stage: 'extract',
      event: 'extracted',
      payload: {
        chars: normalizedText.length,
        format: material.format,
        parser: extracted.parserVersion,
      },
    });

    updateRunProgress(db, run.id, 'structure', { processed: 0 });
    const blocks = parseMarkdownBlocks(normalizedText);
    const structure = buildMarkdownStructure(blocks, normalizedText, { filename: material.filename });
    addIngestEvent(db, {
      runId: run.id,
      stage: 'structure',
      event: 'structured',
      payload: { chapters: 1, sections: structure.sections.length },
    });

    const documentVersionId = `dv_${randomUUID()}`;
    const previous = db
      .prepare(
        `SELECT * FROM document_versions WHERE material_id = ? AND is_current = 1
         ORDER BY version_no DESC LIMIT 1`,
      )
      .get(material.id);
    const nextVersionNo = previous ? previous.version_no + 1 : 1;
    const chapterId = `ch_${shortHash(`${documentVersionId}:1`)}`;
    const sectionIds = structure.sections.map((section) => `sec_${shortHash(`${documentVersionId}:${section.headingPath}`)}`);
    structure.sections.forEach((section, index) => {
      section.id = sectionIds[index];
    });

    updateRunProgress(db, run.id, 'chunk', { processed: 0 });
    const chunks = chunkDocument(structure, normalizedText, {
      materialId: material.id,
      materialTitle: material.title,
      documentVersionId,
      sectionIds,
    });
    const totalTokens = chunks.reduce((sum, chunk) => sum + chunk.tokenCount, 0);
    addIngestEvent(db, {
      runId: run.id,
      stage: 'chunk',
      event: 'chunked',
      payload: { chunks: chunks.length, tokens: totalTokens },
    });

    updateRunProgress(db, run.id, 'embed', { processed: 0, total: chunks.length });
    const embedStarted = performance.now();
    const vectors = new Array(chunks.length);
    for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(offset, offset + EMBED_BATCH_SIZE);
      const batchVectors = await provider.embed(batch.map((chunk) => chunk.embeddingText));
      batchVectors.forEach((vector, index) => {
        vectors[offset + index] = vector;
      });
      updateRunProgress(db, run.id, 'embed', {
        processed: Math.min(offset + batch.length, chunks.length),
        total: chunks.length,
      });
    }
    const embeddingMs = Math.round(performance.now() - embedStarted);
    const embeddingVersion = provider.version;
    const model = provider.model;
    const dim = provider.dim;

    const chunksBySection = new Map();
    const chunkIndexById = new Map();
    chunks.forEach((chunk, index) => {
      chunkIndexById.set(chunk.id, index);
      if (!chunksBySection.has(chunk.sectionId)) chunksBySection.set(chunk.sectionId, []);
      chunksBySection.get(chunk.sectionId).push(chunk);
    });
    const sectionVectors = new Map();
    for (const section of structure.sections) {
      const sectionChunks = chunksBySection.get(section.id) ?? [];
      if (sectionChunks.length === 0) continue;
      const sectionVector = meanVectors(
        sectionChunks.map((chunk) => vectors[chunkIndexById.get(chunk.id)]),
      );
      if (sectionVector) sectionVectors.set(section.id, sectionVector);
    }
    const chapterVector = meanVectors([...sectionVectors.values()]);

    updateRunProgress(db, run.id, 'index', { processed: chunks.length, total: chunks.length });
    const stats = {
      chapters: 1,
      sections: structure.sections.length,
      chunks: chunks.length,
      tokens: totalTokens,
      embedding_ms: embeddingMs,
      elapsed_ms: Math.round(performance.now() - started),
      model,
      dim,
      embedding_version: embeddingVersion,
    };

    withTransaction(db, () => {
      if (previous) {
        db.prepare(
          `UPDATE document_versions SET status = 'superseded', is_current = 0 WHERE id = ?`,
        ).run(previous.id);
        db.prepare(
          `UPDATE sections SET status = 'stale', updated_at = ? WHERE document_version_id = ?`,
        ).run(nowIso(), previous.id);
        db.prepare(
          `UPDATE node_mappings
           SET status = 'stale', stale_reason = 'source_changed', updated_at = ?
           WHERE section_id IN (SELECT id FROM sections WHERE document_version_id = ?)`,
        ).run(nowIso(), previous.id);
        db.prepare('DELETE FROM chunks WHERE document_version_id = ?').run(previous.id);
        db.prepare(
          `DELETE FROM section_embeddings WHERE section_id IN (
             SELECT id FROM sections WHERE document_version_id = ?
           )`,
        ).run(previous.id);
        db.prepare(
          `DELETE FROM chapter_embeddings WHERE chapter_id IN (
             SELECT id FROM chapters WHERE document_version_id = ?
           )`,
        ).run(previous.id);
      }

      db.prepare(
        `INSERT INTO document_versions
         (id, material_id, snapshot_id, supersedes_id, version_no, normalized_text,
          normalized_text_hash, parser_version, normalization_version, status, is_current, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, ?)`,
      ).run(
        documentVersionId,
        material.id,
        snapshot.id,
        previous?.id ?? null,
        nextVersionNo,
        normalizedText,
        sha256Hex(normalizedText),
        extracted.parserVersion,
        NORMALIZATION_VERSION,
        nowIso(),
      );

      db.prepare(
        `INSERT INTO chapters
         (id, material_id, document_version_id, ordinal, title, title_override, heading_path,
          heading_source, char_start, char_end, token_count, page_start, page_end, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(
        chapterId,
        material.id,
        documentVersionId,
        structure.chapter.ordinal,
        structure.chapter.title,
        structure.chapter.headingPath,
        structure.chapter.headingSource,
        structure.chapter.charStart,
        structure.chapter.charEnd,
        structure.chapter.tokenCount,
        nowIso(),
        nowIso(),
      );

      const insertSection = db.prepare(
        `INSERT INTO sections
         (id, chapter_id, document_version_id, parent_section_id, ordinal, depth, title,
          title_override, heading_path, heading_source, extraction_quality,
          char_start, char_end, text_hash, token_count, version, status,
          page_start, page_end, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'normal', ?, ?, ?, ?, 1, 'active', NULL, NULL, ?, ?)`,
      );
      for (const section of structure.sections) {
        insertSection.run(
          section.id,
          chapterId,
          documentVersionId,
          section.parentIndex == null ? null : sectionIds[section.parentIndex],
          section.ordinal,
          section.depth,
          section.title,
          section.headingPath,
          section.headingSource,
          section.charStart,
          section.charEnd,
          section.textHash,
          section.tokenCount,
          nowIso(),
          nowIso(),
        );
      }

      const insertChunk = db.prepare(
        `INSERT INTO chunks
         (id, section_id, document_version_id, ordinal, char_start, char_end, text,
          embedding_text, terms, token_count, content_hash, chunker_version,
          normalization_version, lexical_version, page_start, page_end, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      );
      for (const chunk of chunks) {
        insertChunk.run(
          chunk.id,
          chunk.sectionId,
          documentVersionId,
          chunk.ordinal,
          chunk.charStart,
          chunk.charEnd,
          chunk.text,
          chunk.embeddingText,
          chunk.terms,
          chunk.tokenCount,
          chunk.contentHash,
          chunk.chunkerVersion,
          chunk.normalizationVersion,
          chunk.lexicalVersion,
          nowIso(),
        );
      }

      const insertChunkEmbedding = db.prepare(
        `INSERT INTO chunk_embeddings
         (chunk_id, embedding_version, model, dim, vector, source_text_hash, normalized, status,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
      );
      chunks.forEach((chunk, index) => {
        insertChunkEmbedding.run(
          chunk.id,
          embeddingVersion,
          model,
          dim,
          vectorToBuffer(vectors[index]),
          sha256Hex(chunk.embeddingText),
          nowIso(),
          nowIso(),
        );
      });

      const insertSectionEmbedding = db.prepare(
        `INSERT INTO section_embeddings
         (section_id, embedding_version, model, dim, vector, source, source_text_hash, status,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'mean_child', ?, 'active', ?, ?)`,
      );
      for (const section of structure.sections) {
        const vector = sectionVectors.get(section.id);
        if (!vector) continue;
        insertSectionEmbedding.run(
          section.id,
          embeddingVersion,
          model,
          dim,
          vectorToBuffer(vector),
          sha256Hex(section.text),
          nowIso(),
          nowIso(),
        );
      }

      if (chapterVector) {
        db.prepare(
          `INSERT INTO chapter_embeddings
           (chapter_id, embedding_version, model, dim, vector, source, source_text_hash, status,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'mean_section', ?, 'active', ?, ?)`,
        ).run(
          chapterId,
          embeddingVersion,
          model,
          dim,
          vectorToBuffer(chapterVector),
          sha256Hex(normalizedText),
          nowIso(),
          nowIso(),
        );
      }

      const insertEdge = db.prepare(
        `INSERT OR IGNORE INTO chunk_edges (from_chunk_id, to_chunk_id, relation, created_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const section of structure.sections) {
        const sectionChunks = chunksBySection.get(section.id) ?? [];
        for (let i = 0; i < sectionChunks.length - 1; i += 1) {
          insertEdge.run(sectionChunks[i].id, sectionChunks[i + 1].id, 'next', nowIso());
          insertEdge.run(sectionChunks[i + 1].id, sectionChunks[i].id, 'prev', nowIso());
        }
      }

      setMaterialReady(db, material.id, { textChars: normalizedText.length });
      setIndexState(db, 'active_embedding_version', {
        version: embeddingVersion,
        model,
        dim,
      });
      setIndexState(db, 'active_chunker_version', CHUNKER_VERSION);
      setIndexState(db, 'fts_version', LEXICAL_VERSION);
      setIndexState(db, 'last_ingest_at', { at: nowIso(), material_id: material.id });
      completeIngestRun(db, run.id, { documentVersionId, stats });
    });

    return { ok: true, documentVersionId, stats };
  } catch (error) {
    failIngestRun(db, run.id, error);
    return { ok: false, error };
  }
}

export async function processNextIngestRun(db, provider) {
  const run = claimNextIngestRun(db);
  if (!run) return null;
  return processIngestRun(db, run, provider);
}

export function startIngestWorker(db, {
  provider,
  intervalMs = 300,
  onError = (error) => console.error('[kb ingest]', error),
} = {}) {
  requeueRunningRuns(db);
  let stopped = false;
  let ticking = false;
  let timer = null;

  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    try {
      while (!stopped) {
        const run = claimNextIngestRun(db);
        if (!run) break;
        const result = await processIngestRun(db, run, provider);
        if (!result.ok) onError(result.error);
      }
    } catch (error) {
      onError(error);
    } finally {
      ticking = false;
    }
  }

  timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
    tick,
  };
}

export { getIngestRun };
