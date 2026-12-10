import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { openDb } from '../db.mjs';
import { createUploadedMaterial, getLibraryTree, listMaterials } from './store.mjs';
import { processNextIngestRun } from './ingest.mjs';
import { createFakeEmbeddingProvider } from './embed.mjs';
import { extractDocument } from './extract.mjs';

const HTML = `<!doctype html><html><body>
<script>alert('bad')</script>
<main>
  <h1>RAG 图解</h1>
  <h2>流程</h2>
  <p>用户问题先检索，再生成回答。</p>
  <ul><li>chunk</li><li>embedding</li></ul>
  <table><tr><th>步骤</th><th>说明</th></tr><tr><td>检索</td><td>找相关片段</td></tr></table>
</main></body></html>`;

function hashOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function makePptx() {
  const zip = new JSZip();
  zip.file(
    'ppt/slides/slide1.xml',
    `<p:sld><p:sp><p:txBody>
      <a:p><a:r><a:t>第一页标题</a:t></a:r></a:p>
      <a:p><a:r><a:t>正文 A</a:t></a:r></a:p>
    </p:txBody></p:sp><a:tailEnd/></p:sld>`,
  );
  zip.file(
    'ppt/slides/slide2.xml',
    `<p:sld><p:sp><p:txBody>
      <a:p><a:r><a:t>第二页标题</a:t></a:r></a:p>
      <a:p><a:r><a:t>正文 B</a:t></a:r></a:p>
    </p:txBody></p:sp><a:tailEnd/></p:sld>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('html extractor produces headings, lists and tables', async () => {
  const extracted = await extractDocument({
    format: 'html',
    buffer: Buffer.from(HTML),
    filename: 'rag.html',
  });
  assert.equal(extracted.parserVersion, 'html-v1');
  assert.match(extracted.markdown, /^# RAG 图解/m);
  assert.match(extracted.markdown, /^## .*程/m);
  assert.match(extracted.markdown, /- chunk/);
  assert.match(extracted.markdown, /\| 步骤 \| 说明 \|/);
  assert.doesNotMatch(extracted.markdown, /alert\('bad'\)/);
});

test('pptx extractor reads slide text and ignores other a:t tags', async () => {
  const buffer = await makePptx();
  const extracted = await extractDocument({
    format: 'pptx',
    buffer,
    filename: 'demo.pptx',
  });
  assert.equal(extracted.parserVersion, 'pptx-v1');
  assert.match(extracted.markdown, /## 第 1 页：第一页标题/);
  assert.match(extracted.markdown, /正文 A/);
  assert.match(extracted.markdown, /## 第 2 页：第二页标题/);
  assert.doesNotMatch(extracted.markdown, /<a:t|<p:sld/);
});

test('collection groups multiple documents and ingests html/pptx', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-formats-'));
  const htmlBuffer = Buffer.from(HTML);
  const pptxBuffer = await makePptx();
  const htmlHash = hashOf(htmlBuffer);
  const pptxHash = hashOf(pptxBuffer);
  const htmlPath = join(dir, `${htmlHash}.html`);
  const pptxPath = join(dir, `${pptxHash}.pptx`);
  await writeFile(htmlPath, htmlBuffer);
  await writeFile(pptxPath, pptxBuffer);

  const db = openDb(':memory:');
  const html = createUploadedMaterial(db, {
    id: 'mat_html',
    title: 'RAG 图解',
    filename: 'rag.html',
    format: 'html',
    sizeBytes: htmlBuffer.length,
    textChars: HTML.length,
    contentHash: htmlHash,
    storedPath: htmlPath,
    collectionTitle: '第 1 章 RAG',
    collectionFolder: '01-rag',
  });
  const pptx = createUploadedMaterial(db, {
    id: 'mat_pptx',
    title: 'RAG 课件',
    filename: 'rag.pptx',
    format: 'pptx',
    sizeBytes: pptxBuffer.length,
    contentHash: pptxHash,
    storedPath: pptxPath,
    collectionTitle: '第 1 章 RAG',
    collectionFolder: '01-rag',
  });
  assert.equal(html.collection.id, pptx.collection.id);

  const provider = createFakeEmbeddingProvider({ dim: 1024 });
  assert.equal((await processNextIngestRun(db, provider)).ok, true);
  assert.equal((await processNextIngestRun(db, provider)).ok, true);

  const materials = db.prepare('SELECT id, format, status FROM materials ORDER BY id').all();
  assert.deepEqual(materials.map((row) => row.status), ['ready', 'ready']);
  const versions = db.prepare('SELECT material_id, parser_version FROM document_versions ORDER BY material_id').all();
  assert.deepEqual(versions.map((row) => row.parser_version), ['html-v1', 'pptx-v1']);

  const tree = getLibraryTree(db);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].title, '第 1 章 RAG');
  assert.equal(tree[0].documents.length, 2);
  assert.ok(tree[0].documents.every((document) => document.section_count > 0));

  const list = listMaterials(db);
  assert.ok(list.every((row) => row.collection_title === '第 1 章 RAG'));
});
