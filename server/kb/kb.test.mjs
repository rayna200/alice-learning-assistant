import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.mjs';
import { migrateKb } from './schema.mjs';
import { buildMarkdownStructure, normalizeMarkdown, parseMarkdownBlocks } from './markdown.mjs';
import { chunkDocument } from './chunk.mjs';
import { createUploadedMaterial, getMaterialTree, listMaterials } from './store.mjs';
import { processNextIngestRun } from './ingest.mjs';
import { bufferToVector, createFakeEmbeddingProvider } from './embed.mjs';

const SAMPLE_MD = `# RAG 与知识库

RAG 先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。检索质量取决于 chunk 切分和 embedding。

## 2.1 为什么需要检索

上下文窗口有限，整章塞进去成本高、噪声大。检索只取相关片段，能降低成本并提高引用精度。

### 2.1.1 一个常见误区

把整章直接塞进提示词，模型容易忽略中间内容。

## 2.2 切块

chunk 太大，噪声多、定位差；chunk 太小，上下文不完整。工程上按结构切分，再在节内递归切分，并保留标题路径。

- 要点一：按节边界切
- 要点二：表格整体保留

| 策略 | 优点 | 缺点 |
| --- | --- | --- |
| 固定长度 | 简单 | 断句 |
| 结构切分 | 语义完整 | 依赖解析 |
`;

const LONG_PARAGRAPH =
  '检索增强生成先从材料里检索相关片段，再把片段放进上下文，让模型基于片段回答，并给出引用。检索质量取决于两个环节：chunk 切分是否保留了完整语义，embedding 是否能表达中文语义。chunk 太大，噪声多、定位差；chunk 太小，上下文不完整、指代不清。';

const INGEST_MD = `${SAMPLE_MD}

## 2.3 长节

${Array.from({ length: 12 }, (_, index) => `第${index + 1}段：${LONG_PARAGRAPH}`).join('\n\n')}
`;

test('markdown structure and chunk spans are stable', () => {
  const text = normalizeMarkdown(SAMPLE_MD);
  const blocks = parseMarkdownBlocks(text);
  const structure = buildMarkdownStructure(blocks, text, { filename: 'rag.md' });
  assert.equal(structure.chapter.title, 'RAG 与知识库');
  assert.equal(structure.sections.length, 4);
  assert.equal(structure.sections[2].depth, 2);
  assert.equal(structure.sections[2].parentIndex, 1);

  const sectionIds = structure.sections.map((_, index) => `sec_${index}`);
  const chunks = chunkDocument(structure, text, {
    materialId: 'mat_test',
    materialTitle: 'RAG 与知识库',
    documentVersionId: 'dv_test',
    sectionIds,
  });
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.equal(text.slice(chunk.charStart, chunk.charEnd), chunk.text);
    assert.ok(chunk.tokenCount > 0);
  }
  const ids = chunks.map((chunk) => chunk.id);
  assert.equal(new Set(ids).size, ids.length);

  const again = chunkDocument(structure, text, {
    materialId: 'mat_test',
    materialTitle: 'RAG 与知识库',
    documentVersionId: 'dv_test',
    sectionIds,
  });
  assert.deepEqual(again.map((chunk) => chunk.id), ids);
});

test('long section splits with overlap and stays within hard max', () => {
  const raw = `# 长文测试\n\n## 第1节\n\n${Array.from({ length: 14 }, () => LONG_PARAGRAPH).join('\n\n')}`;
  const text = normalizeMarkdown(raw);
  const structure = buildMarkdownStructure(parseMarkdownBlocks(text), text, { filename: 'long.md' });
  const chunks = chunkDocument(structure, text, {
    materialId: 'mat_long',
    materialTitle: '长文测试',
    documentVersionId: 'dv_long',
    sectionIds: ['sec_long'],
  });
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].charEnd > chunks[1].charStart, 'expected overlap');
  for (const chunk of chunks) {
    assert.ok(chunk.tokenCount <= 1000);
    assert.equal(text.slice(chunk.charStart, chunk.charEnd), chunk.text);
  }
});

test('ingest writes L0-L5 and builds views with fake embeddings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-ingest-'));
  const buffer = Buffer.from(INGEST_MD, 'utf8');
  const hash = createHash('sha256').update(buffer).digest('hex');
  const storedPath = join(dir, `${hash}.md`);
  await writeFile(storedPath, buffer);

  const db = openDb(':memory:');
  const created = createUploadedMaterial(db, {
    id: 'mat_ingest',
    title: 'RAG 与知识库',
    filename: 'rag.md',
    format: 'md',
    sizeBytes: buffer.length,
    textChars: INGEST_MD.length,
    contentHash: hash,
    storedPath,
  });
  assert.equal(created.material.status, 'pending');
  assert.ok(created.run?.id);

  const result = await processNextIngestRun(db, createFakeEmbeddingProvider({ dim: 1024 }));
  assert.equal(result.ok, true);
  assert.equal(result.stats.dim, 1024);

  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get('mat_ingest');
  assert.equal(material.status, 'ready');
  const version = db
    .prepare('SELECT * FROM document_versions WHERE material_id = ? AND is_current = 1')
    .get('mat_ingest');
  assert.equal(version.status, 'ready');
  assert.equal(version.version_no, 1);
  assert.equal(version.normalized_text.length, material.text_chars);

  const counts = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM chapters) AS chapters,
        (SELECT COUNT(*) FROM sections) AS sections,
        (SELECT COUNT(*) FROM chunks) AS chunks,
        (SELECT COUNT(*) FROM chunk_embeddings) AS chunk_embeddings,
        (SELECT COUNT(*) FROM section_embeddings) AS section_embeddings,
        (SELECT COUNT(*) FROM chapter_embeddings) AS chapter_embeddings,
        (SELECT COUNT(*) FROM chunk_edges) AS chunk_edges`,
    )
    .get();
  assert.equal(counts.chapters, 1);
  assert.equal(counts.sections, result.stats.sections);
  assert.equal(counts.chunks, result.stats.chunks);
  assert.equal(counts.chunk_embeddings, counts.chunks);
  assert.equal(counts.section_embeddings, counts.sections);
  assert.equal(counts.chapter_embeddings, 1);
  assert.ok(counts.chunk_edges > 0);

  const rows = db.prepare('SELECT * FROM chunks ORDER BY id').all();
  for (const row of rows) {
    assert.equal(version.normalized_text.slice(row.char_start, row.char_end), row.text);
    const embedding = db
      .prepare('SELECT vector FROM chunk_embeddings WHERE chunk_id = ?')
      .get(row.id);
    assert.equal(bufferToVector(embedding.vector).length, 1024);
  }

  const fts = db.prepare("SELECT chunk_id FROM chunk_fts WHERE chunk_fts MATCH '检索'").all();
  assert.ok(fts.length > 0);

  const child = db.prepare('SELECT * FROM child_unit LIMIT 1').get();
  assert.equal(child.material_status, 'ready');
  assert.equal(child.version_is_current, 1);
  const parent = db.prepare('SELECT * FROM parent_unit LIMIT 1').get();
  assert.ok(parent.display_text.length > 0);
  assert.ok(parent.child_count > 0);
  const chapter = db.prepare('SELECT * FROM chapter_unit LIMIT 1').get();
  assert.ok(chapter.section_count > 0);

  const list = listMaterials(db);
  assert.equal(list[0].ingest_status, 'ready');
  const tree = getMaterialTree(db, 'mat_ingest');
  assert.equal(tree.version.version_no, 1);
  assert.ok(tree.chapters[0].sections.length > 0);

  const duplicate = createUploadedMaterial(db, {
    id: 'mat_duplicate',
    title: 'dup',
    filename: 'rag.md',
    format: 'md',
    sizeBytes: buffer.length,
    textChars: INGEST_MD.length,
    contentHash: hash,
    storedPath,
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM materials').get().n, 1);
});

test('migrates the old minimal materials table', () => {
  const dir = join(tmpdir(), `kb-migrate-${Date.now()}.db`);
  const db = new DatabaseSync(dir);
  db.exec(`
    CREATE TABLE materials (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      format TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      status TEXT NOT NULL,
      text_chars INTEGER,
      content_hash TEXT NOT NULL UNIQUE,
      stored_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO materials VALUES ('mat_old','旧材料','old.md','md',100,'ready',100,'hash_old','data/materials/old.md','2026-12-09T00:00:00.000Z')`,
  ).run();
  migrateKb(db);
  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get('mat_old');
  assert.equal(material.kind, 'base');
  assert.equal(material.status, 'pending');
  assert.equal(material.trust_tier, 'T0');
  assert.equal(material.role, 'course');
  assert.equal(material.deleted_at, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artifacts').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ingest_runs').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM collections').get().n, 1);
  assert.ok(material.collection_id);
  assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 3);
  db.close();
});

test('migrates legacy quiz-era KB tables without document_version_id', () => {
  const dir = join(tmpdir(), `kb-migrate-legacy-kb-${Date.now()}.db`);
  const db = new DatabaseSync(dir);
  db.exec(`
    CREATE TABLE materials (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      filename TEXT NOT NULL,
      format TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      status TEXT NOT NULL,
      embedding_status TEXT NOT NULL DEFAULT 'pending',
      text_chars INTEGER,
      content_hash TEXT NOT NULL UNIQUE,
      stored_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE chapters (
      id TEXT PRIMARY KEY,
      material_id TEXT NOT NULL REFERENCES materials(id),
      title TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE sections (
      id TEXT PRIMARY KEY,
      chapter_id TEXT NOT NULL REFERENCES chapters(id),
      title TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE chunks (
      id TEXT PRIMARY KEY,
      section_id TEXT NOT NULL REFERENCES sections(id),
      material_id TEXT NOT NULL REFERENCES materials(id),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO materials VALUES ('mat_old','旧材料','old.md','md',100,'ready','pending',100,'hash_old','data/materials/old.md','2026-12-09T00:00:00.000Z');
    INSERT INTO chapters VALUES ('ch_old','mat_old','旧章',0,'2026-12-09T00:00:00.000Z');
    INSERT INTO sections VALUES ('sec_old','ch_old','旧节',0,'2026-12-09T00:00:00.000Z');
    INSERT INTO chunks VALUES ('chk_old','sec_old','mat_old','旧 chunk','2026-12-09T00:00:00.000Z');
  `);
  migrateKb(db);
  const columns = db.prepare('PRAGMA table_info(chapters)').all().map((column) => column.name);
  assert.ok(columns.includes('document_version_id'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n, 0);
  const material = db.prepare('SELECT * FROM materials WHERE id = ?').get('mat_old');
  assert.equal(material.kind, 'base');
  assert.equal(material.status, 'pending');
  db.close();
});
