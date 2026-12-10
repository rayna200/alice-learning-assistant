import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  openDb,
  createConversation,
  createUnit,
  getConversation,
  getState,
  getPlanItems,
  getMemory,
} from './db.mjs';
import {
  createUploadedMaterial,
  getIndexState,
  getIngestRun,
  getLibraryTree,
  getMaterialByHash,
  getMaterialTree,
  listMaterials,
  reingestMaterial,
  restoreMaterial,
  setMaterialRole,
  softDeleteMaterial,
} from './kb/store.mjs';
import { createOllamaEmbeddingProvider, loadEmbeddingConfig } from './kb/embed.mjs';
import { startIngestWorker } from './kb/ingest.mjs';
import { createReranker, getRerankConfig } from './kb/rerank.mjs';
import {
  getRetrievalCalibration,
  getRetrievalConfig,
  searchKnowledge,
} from './kb/retrieval.mjs';
import { runTurn } from './agent.mjs';

const PORT = Number(process.env.AGENT_PORT ?? 8787);
const HOST = '127.0.0.1';
const ARTIFACT_DIR = resolve('data/artifacts');
await mkdir(ARTIFACT_DIR, { recursive: true });

const db = openDb();
const embeddingConfig = loadEmbeddingConfig(process.env);
const retrievalConfig = getRetrievalConfig(process.env);
const rerankConfig = getRerankConfig(process.env);
const reranker = createReranker(rerankConfig);
const embeddingProvider = createOllamaEmbeddingProvider(embeddingConfig);
const ingestWorker = startIngestWorker(db, { provider: embeddingProvider });
const consoleHtml = readFileSync(new URL('./console.html', import.meta.url), 'utf8');
const app = Fastify({ logger: false });
await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 40 } });
app.addHook('onClose', async () => {
  ingestWorker.stop();
});

app.get('/', async (_req, reply) => reply.redirect('/agent'));
app.get('/agent', async (_req, reply) => reply.type('text/html; charset=utf-8').send(consoleHtml));
app.get('/api/health', async () => {
  const activeEmbedding = getIndexState(db, 'active_embedding_version');
  const calibration = getRetrievalCalibration(db);
  return {
    ok: true,
    db: 'agent-skeleton',
    kb: 'v1',
    embedding: {
      provider: embeddingProvider.kind,
      model: embeddingProvider.model,
      dim: embeddingProvider.dim,
    },
    retrieval: {
      embedding_version: activeEmbedding?.version ?? null,
      calibrated: Boolean(calibration),
      thresholds: calibration?.thresholds ?? {
        full: retrievalConfig.tFull,
        partial: retrievalConfig.tPartial,
      },
      rerank: reranker?.status() ?? { enabled: false },
    },
    at: new Date().toISOString(),
  };
});

app.get('/api/materials', async () => ({ materials: listMaterials(db) }));

app.get('/api/library/tree', async () => ({ collections: getLibraryTree(db) }));

app.get('/api/materials/:id/tree', async (req, reply) => {
  const tree = getMaterialTree(db, req.params.id);
  if (!tree) return reply.code(404).send({ code: 'MATERIAL_NOT_FOUND', message: 'material not found' });
  return tree;
});

app.delete('/api/materials/:id', async (req, reply) => {
  const material = db.prepare('SELECT id FROM materials WHERE id = ?').get(req.params.id);
  if (!material) return reply.code(404).send({ code: 'MATERIAL_NOT_FOUND', message: 'material not found' });
  return { material: softDeleteMaterial(db, req.params.id) };
});

app.post('/api/materials/:id/restore', async (req, reply) => {
  const material = db.prepare('SELECT id FROM materials WHERE id = ?').get(req.params.id);
  if (!material) return reply.code(404).send({ code: 'MATERIAL_NOT_FOUND', message: 'material not found' });
  return { material: restoreMaterial(db, req.params.id) };
});

app.patch('/api/materials/:id', async (req, reply) => {
  const role = req.body?.role;
  if (!['course', 'reference', 'artifact'].includes(role)) {
    return reply.code(400).send({ code: 'INVALID_ROLE', message: 'role must be course/reference/artifact' });
  }
  const material = db.prepare('SELECT id FROM materials WHERE id = ?').get(req.params.id);
  if (!material) return reply.code(404).send({ code: 'MATERIAL_NOT_FOUND', message: 'material not found' });
  return { material: setMaterialRole(db, req.params.id, role) };
});

app.post('/api/materials/:id/reingest', async (req, reply) => {
  try {
    return reply.code(202).send({ run: reingestMaterial(db, req.params.id) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message === 'MATERIAL_NOT_FOUND' ? 404 : 409;
    return reply.code(code).send({ code: message, message });
  }
});

app.get('/api/ingest-runs/:id', async (req, reply) => {
  const run = getIngestRun(db, req.params.id);
  if (!run) return reply.code(404).send({ code: 'INGEST_RUN_NOT_FOUND', message: 'run not found' });
  const events = db
    .prepare(
      `SELECT id, stage, event, payload_json, created_at
       FROM ingest_events WHERE run_id = ? ORDER BY id ASC`,
    )
    .all(req.params.id);
  return { ...run, events };
});

app.post('/api/retrieval/preview', async (req, reply) => {
  const { query, node_id: nodeId = null, top_k: topK = 6 } = req.body ?? {};
  if (typeof query !== 'string' || query.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_QUERY', message: 'query is required' });
  }
  try {
    return await searchKnowledge(db, {
      query: query.trim(),
      nodeId,
      topK: Number(topK) || 6,
      provider: embeddingProvider,
      config: retrievalConfig,
      reranker,
    });
  } catch (error) {
    return reply.code(500).send({
      code: 'RETRIEVAL_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

app.post('/api/materials', async (req, reply) => {
  const saved = [];
  const errors = [];
  const allowed = new Set(['.pdf', '.md', '.txt', '.html', '.htm', '.pptx']);
  const collectionTitle = typeof req.query.collection === 'string' ? req.query.collection.trim() : null;
  const collectionFolder = typeof req.query.source_folder === 'string'
    ? req.query.source_folder.trim()
    : collectionTitle;

  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const original = basename(part.filename || 'material');
      const ext = extname(original).toLowerCase();
      if (!allowed.has(ext)) {
        part.file.resume();
        errors.push({ filename: original, error: 'UNSUPPORTED_TYPE' });
        continue;
      }

      let buffer;
      try {
        buffer = await part.toBuffer();
      } catch (error) {
        errors.push({ filename: original, error: error instanceof Error ? error.message : 'READ_FAILED' });
        continue;
      }
      if (buffer.length === 0) {
        errors.push({ filename: original, error: 'EMPTY_FILE' });
        continue;
      }

      const hash = createHash('sha256').update(buffer).digest('hex');
      const existing = getMaterialByHash(db, hash);
      if (existing) {
        saved.push({ ...existing, duplicate: true, ingest_run_id: null });
        continue;
      }

      const format = ext === '.htm' ? 'html' : ext.slice(1);
      const isText = ['md', 'txt', 'html'].includes(format);
      const text = isText ? buffer.toString('utf8') : null;
      const storedExt = format === 'pdf' ? '.pdf' : format === 'html' ? '.html' : `.${format}`;
      const storedPath = join(ARTIFACT_DIR, hash.slice(0, 2), `${hash}${storedExt}`);
      await mkdir(dirname(storedPath), { recursive: true });
      await writeFile(storedPath, buffer);

      const id = `mat_${randomUUID()}`;
      const title = original.slice(0, original.length - ext.length);
      const created = createUploadedMaterial(db, {
        id,
        title,
        filename: original,
        format,
        sizeBytes: buffer.length,
        textChars: text ? text.length : null,
        contentHash: hash,
        storedPath,
        collectionTitle,
        collectionFolder,
      });
      if (created.duplicate) {
        saved.push({ ...created.material, duplicate: true, ingest_run_id: null });
        continue;
      }
      saved.push({
        ...created.material,
        duplicate: false,
        ingest_run_id: created.run?.id ?? null,
        ingest_status: created.run?.status ?? null,
        ingest_stage: created.run?.stage ?? null,
      });
    }
  } catch (error) {
    return reply.code(413).send({
      code: 'UPLOAD_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const code = saved.length > 0 ? 202 : 400;
  return reply.code(code).send({ materials: saved, errors });
});

app.post('/api/conversations', async (req, reply) => {
  const { title = '新对话', topic = null } = req.body ?? {};
  const id = createConversation(db, { title, topic });
  return reply.code(201).send({ id, title, topic });
});

app.post('/api/conversations/:id/units', async (req, reply) => {
  const conversation = getConversation(db, req.params.id);
  if (!conversation) return reply.code(404).send({ code: 'CONVERSATION_NOT_FOUND', message: 'conversation not found' });
  const { node_id: nodeId = 'context-and-rag', teaching_mode: teachingMode = 'explain' } = req.body ?? {};
  const id = createUnit(db, { conversationId: conversation.id, nodeId, teachingMode });
  return reply.code(201).send({
    id,
    conversation_id: conversation.id,
    node_id: nodeId,
    teaching_mode: teachingMode,
    target_minutes: 20,
    plan: getPlanItems(db, { range: 'today' }),
    memory: getMemory(db, 'profile', '1')?.summary ?? null,
  });
});

app.post('/api/units/:id/turns', async (req, reply) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_TEXT', message: 'text is required' });
  }
  try {
    const result = await runTurn(db, {
      unitId: req.params.id,
      userText: text.trim(),
      mode: 'text',
      embeddingProvider,
      retrievalConfig,
      reranker,
    });
    return result;
  } catch (error) {
    req.log.error(error);
    return reply.code(400).send({
      code: 'TURN_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

app.get('/api/conversations/:id/state', async (req, reply) => {
  const state = getState(db, req.params.id);
  if (!state) return reply.code(404).send({ code: 'CONVERSATION_NOT_FOUND', message: 'conversation not found' });
  return state;
});

app.setErrorHandler((error, _req, reply) => {
  reply.code(500).send({ code: 'SERVER_ERROR', message: error.message });
});

app.listen({ port: PORT, host: HOST }).then(() => {
  console.log(`agent skeleton: http://${HOST}:${PORT}/agent`);
  console.log(`kb ingest: ${embeddingProvider.kind}/${embeddingProvider.model} (${embeddingProvider.dim}d)`);
  console.log(`db: ${new URL('../data/agent-skeleton.db', import.meta.url).pathname}`);
  if (reranker) {
    reranker.warmup()
      .then(() => console.log(`rerank ready: ${reranker.model}`))
      .catch((error) => console.error('[rerank] warmup failed:', error.message));
  }
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
