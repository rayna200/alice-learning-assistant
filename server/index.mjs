import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  openDb,
  createConversation,
  createUnit,
  getConversation,
  getState,
  getUnit,
  getPlanItem,
  getPlanItems,
  getMemory,
  getActiveGoal,
  getConversationGoal,
  listLearningGoals,
  switchGoal,
  addPlanItem,
  updatePlanItem,
  deletePlanItem,
  confirmPlanChange,
  rejectPlanChange,
  updateUnitMode,
  SESSION_MODES,
  today,
  listConversations,
  getPreferences,
  updatePreferences,
  getIdempotency,
  beginIdempotency,
  completeIdempotency,
  failIdempotency,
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
import { getHarnessConfig } from './harness/config.mjs';
import { getAsrConfig, transcribeAudio } from './providers/mimo-asr.mjs';

const PORT = Number(process.env.AGENT_PORT ?? 8787);
const HOST = '127.0.0.1';
const ARTIFACT_DIR = resolve('data/artifacts');
const DIST_DIR = resolve('dist');
const HAS_DIST = existsSync(join(DIST_DIR, 'index.html'));
await mkdir(ARTIFACT_DIR, { recursive: true });

const db = openDb();
const harnessConfig = getHarnessConfig(process.env);
const asrConfig = getAsrConfig();
const embeddingConfig = loadEmbeddingConfig(process.env);
const retrievalConfig = getRetrievalConfig(process.env);
const rerankConfig = getRerankConfig(process.env);
const reranker = createReranker(rerankConfig);
const embeddingProvider = createOllamaEmbeddingProvider(embeddingConfig);
const ingestWorker = startIngestWorker(db, { provider: embeddingProvider });
const consoleHtml = readFileSync(new URL('./console.html', import.meta.url), 'utf8');
const app = Fastify({ logger: false });
await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 40 } });
if (HAS_DIST) {
  await app.register(fastifyStatic, {
    root: DIST_DIR,
    prefix: '/',
    wildcard: true,
    index: ['index.html'],
  });
}
app.addHook('onClose', async () => {
  ingestWorker.stop();
});

if (!HAS_DIST) {
  app.get('/', async (_req, reply) => reply.redirect('/agent'));
}
app.get('/agent', async (_req, reply) => reply.type('text/html; charset=utf-8').send(consoleHtml));
app.get('/api/health', async () => {
  const activeEmbedding = getIndexState(db, 'active_embedding_version');
  const calibration = getRetrievalCalibration(db);
  const thresholds = calibration?.thresholds ?? {
    full: retrievalConfig.tFull,
    partial: retrievalConfig.tPartial,
  };
  const rerank = reranker?.status() ?? { enabled: false };
  return {
    ok: true,
    db: 'agent-skeleton',
    kb: 'v3',
    embedding: {
      provider: embeddingProvider.kind,
      model: embeddingProvider.model,
      dim: embeddingProvider.dim,
    },
    calibrated: Boolean(calibration),
    thresholds,
    rerank,
    harness: {
      mode: harnessConfig.mode,
      model: harnessConfig.model,
      max_tool_calls: harnessConfig.maxToolCalls,
      max_model_rounds: harnessConfig.maxModelRounds,
      search_timeout_ms: harnessConfig.searchTimeoutMs,
      read_timeout_ms: harnessConfig.readTimeoutMs,
      turn_deadline_ms: harnessConfig.turnDeadlineMs,
    },
    asr: asrConfig,
    retrieval: {
      embedding_version: activeEmbedding?.version ?? null,
      calibrated: Boolean(calibration),
      thresholds,
      rerank,
    },
    at: new Date().toISOString(),
  };
});

const TONE_VALUES = new Set(['familiar', 'normal', 'serious']);

app.get('/api/settings', async () => ({ settings: getPreferences(db) }));

app.patch('/api/settings', async (req, reply) => {
  const body = req.body ?? {};
  const patch = {};
  if (body.tone !== undefined) {
    if (!TONE_VALUES.has(body.tone)) {
      return reply.code(400).send({
        code: 'INVALID_TONE',
        message: 'tone must be familiar, normal, or serious',
      });
    }
    patch.tone = body.tone;
  }
  if (body.strict_material !== undefined) {
    if (typeof body.strict_material !== 'boolean') {
      return reply.code(400).send({
        code: 'INVALID_STRICT_MATERIAL',
        message: 'strict_material must be a boolean',
      });
    }
    patch.strict_material = body.strict_material;
  }
  if (body.proactive_enabled !== undefined) {
    if (typeof body.proactive_enabled !== 'boolean') {
      return reply.code(400).send({
        code: 'INVALID_PROACTIVE_ENABLED',
        message: 'proactive_enabled must be a boolean',
      });
    }
    patch.proactive_enabled = body.proactive_enabled;
  }
  return { settings: updatePreferences(db, patch) };
});

app.get('/api/goals', async (req) => {
  const conversationId =
    typeof req.query?.conversation_id === 'string' && req.query.conversation_id
      ? req.query.conversation_id
      : null;
  return {
    active: getActiveGoal(db),
    goals: listLearningGoals(db),
    conversation_goal: conversationId ? getConversationGoal(db, conversationId) : null,
  };
});

app.post('/api/goals/switch', async (req, reply) => {
  const body = req.body ?? {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    return reply.code(400).send({ code: 'GOAL_TEXT_REQUIRED', message: 'text is required' });
  }
  const dailyMinutes = body.daily_minutes === undefined ? 20 : Number(body.daily_minutes);
  if (!Number.isInteger(dailyMinutes) || dailyMinutes < 5 || dailyMinutes > 120) {
    return reply.code(400).send({
      code: 'INVALID_DAILY_MINUTES',
      message: 'daily_minutes must be an integer from 5 to 120',
    });
  }
  const conversationId =
    typeof body.conversation_id === 'string' && body.conversation_id ? body.conversation_id : null;
  if (conversationId && !getConversation(db, conversationId)) {
    return reply.code(404).send({ code: 'CONVERSATION_NOT_FOUND', message: 'conversation not found' });
  }
  const result = switchGoal(db, { text, dailyMinutes, conversationId });
  return {
    active: result.goal,
    goal: result.goal,
    archived: result.archived,
    goals: listLearningGoals(db),
    conversation_goal: conversationId ? getConversationGoal(db, conversationId) : null,
  };
});

app.get('/api/materials', async () => ({ materials: listMaterials(db) }));

app.post('/api/asr', async (req, reply) => {
  if (!asrConfig.enabled) {
    return reply.code(503).send({ code: 'ASR_NOT_CONFIGURED', message: 'MIMO_ASR_KEY / MIMO_API_KEY missing' });
  }
  let buffer = null;
  let filename = 'speech.wav';
  try {
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      filename = part.filename || filename;
      buffer = await part.toBuffer();
      break;
    }
  } catch (error) {
    return reply.code(413).send({
      code: 'ASR_UPLOAD_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!buffer || buffer.length === 0) {
    return reply.code(400).send({ code: 'ASR_EMPTY_AUDIO', message: 'audio file is required' });
  }
  if (buffer.length > 7_500_000) {
    return reply.code(413).send({
      code: 'ASR_AUDIO_TOO_LARGE',
      message: 'audio is too large (max ~7.5MB raw / 10MB base64)',
    });
  }
  const ext = extname(filename).toLowerCase();
  if (!['.wav', '.mp3'].includes(ext)) {
    return reply.code(400).send({
      code: 'ASR_UNSUPPORTED_FORMAT',
      message: 'only wav and mp3 are supported',
    });
  }
  try {
    const result = await transcribeAudio({
      buffer,
      format: ext === '.mp3' ? 'mp3' : 'wav',
      language: asrConfig.language,
    });
    return { ok: true, ...result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('ASR_NOT_CONFIGURED')) {
      return reply.code(503).send({ code: 'ASR_NOT_CONFIGURED', message });
    }
    if (message.startsWith('ASR_AUDIO_TOO_LARGE')) {
      return reply.code(413).send({ code: 'ASR_AUDIO_TOO_LARGE', message });
    }
    if (message.startsWith('ASR_EMPTY')) {
      return reply.code(422).send({ code: 'ASR_EMPTY_RESULT', message });
    }
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return reply.code(504).send({ code: 'ASR_TIMEOUT', message });
    }
    return reply.code(502).send({ code: 'ASR_FAILED', message });
  }
});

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
        const material = existing.deleted_at ? restoreMaterial(db, existing.id) : existing;
        saved.push({
          ...material,
          duplicate: true,
          restored: Boolean(existing.deleted_at),
          ingest_run_id: null,
        });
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

app.post('/api/tts', async (req, reply) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_TEXT', message: 'text is required' });
  }

  const apiKey = process.env.BREEZE_API_KEY;
  const voiceId = process.env.BREEZE_VOICE_ID;
  if (!apiKey || !voiceId) {
    return reply.code(503).send({
      code: 'TTS_NOT_CONFIGURED',
      message: 'BREEZE_API_KEY / BREEZE_VOICE_ID missing',
    });
  }

  const base = (process.env.BREEZE_BASE_URL || 'https://api.breeze.blue/v1').replace(/\/+$/, '');
  const outputFormat = process.env.BREEZE_OUTPUT_FORMAT || 'mp3';
  const speakText = text.trim().replace(/\s+/g, ' ').slice(0, 2000);
  const url = `${base}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`;

  try {
    const ttsRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({ text: speakText, language_code: 'zh' }),
      signal: AbortSignal.timeout(30000),
    });

    if (!ttsRes.ok) {
      const detail = await ttsRes.text().catch(() => '');
      return reply.code(502).send({
        code: 'TTS_FAILED',
        message: `Breezeblue HTTP ${ttsRes.status}: ${detail.slice(0, 300)}`,
      });
    }

    const audio = Buffer.from(await ttsRes.arrayBuffer());
    return reply
      .header('content-type', ttsRes.headers.get('content-type') || 'audio/mpeg')
      .header('cache-control', 'no-store')
      .send(audio);
  } catch (error) {
    return reply.code(504).send({
      code: 'TTS_TIMEOUT',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

app.post('/api/tts/stream', async (req, reply) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_TEXT', message: 'text is required' });
  }

  const apiKey = process.env.BREEZE_API_KEY;
  const voiceId = process.env.BREEZE_VOICE_ID;
  if (!apiKey || !voiceId) {
    return reply.code(503).send({
      code: 'TTS_NOT_CONFIGURED',
      message: 'BREEZE_API_KEY / BREEZE_VOICE_ID missing',
    });
  }

  const base = (process.env.BREEZE_BASE_URL || 'https://api.breeze.blue/v1').replace(/\/+$/, '');
  const speakText = text.trim().replace(/\s+/g, ' ').slice(0, 1000);
  const url = `${base}/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=pcm`;

  let ttsRes;
  try {
    ttsRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({ text: speakText, language_code: 'zh' }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    return reply.code(504).send({
      code: 'TTS_TIMEOUT',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  if (!ttsRes.ok || !ttsRes.body) {
    const detail = await ttsRes.text().catch(() => '');
    return reply.code(502).send({
      code: 'TTS_FAILED',
      message: `Breezeblue HTTP ${ttsRes.status}: ${detail.slice(0, 300)}`,
    });
  }

  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'audio/pcm',
    'cache-control': 'no-store',
    'x-sample-rate': '24000',
    'x-channels': '1',
    'x-bit-depth': '16',
  });

  const reader = ttsRes.body.getReader();
  reply.raw.on('close', () => {
    void reader.cancel().catch(() => {});
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) reply.raw.write(Buffer.from(value));
    }
  } catch {
    // Client disconnected or provider stream ended unexpectedly.
  }
  reply.raw.end();
});

app.get('/api/conversations', async () => ({ conversations: listConversations(db) }));

app.post('/api/conversations', async (req, reply) => {
  const { title = '新对话', topic = null } = req.body ?? {};
  const id = createConversation(db, { title, topic });
  return reply.code(201).send({ id, title, topic });
});

app.post('/api/conversations/:id/units', async (req, reply) => {
  const conversation = getConversation(db, req.params.id);
  if (!conversation) return reply.code(404).send({ code: 'CONVERSATION_NOT_FOUND', message: 'conversation not found' });
  const { node_id: nodeId = 'context-and-rag', teaching_mode: rawMode = 'explain' } = req.body ?? {};
  const teachingMode = SESSION_MODES.includes(rawMode) ? rawMode : 'explain';
  const id = createUnit(db, { conversationId: conversation.id, nodeId, teachingMode });
  const goal = getConversationGoal(db, conversation.id);
  return reply.code(201).send({
    id,
    conversation_id: conversation.id,
    node_id: nodeId,
    teaching_mode: teachingMode,
    target_minutes: 20,
    goal,
    plan: getPlanItems(db, { range: 'today', goalId: goal?.goal_id ?? null }),
    memory: getMemory(db, 'profile', '1')?.summary ?? null,
  });
});

app.patch('/api/units/:id/mode', async (req, reply) => {
  const unit = getUnit(db, req.params.id);
  if (!unit) return reply.code(404).send({ code: 'UNIT_NOT_FOUND', message: 'unit not found' });
  const { mode } = req.body ?? {};
  if (!SESSION_MODES.includes(mode)) {
    return reply.code(400).send({ code: 'INVALID_MODE', message: 'mode must be explain, quiz, interview, or review' });
  }
  const saved = updateUnitMode(db, req.params.id, mode);
  return { id: req.params.id, mode: saved };
});

const PLAN_STATUSES = new Set(['planned', 'done', 'skipped']);

function planItemFields(body = {}) {
  const fields = {};
  if (body.date !== undefined) fields.date = body.date;
  if (body.activity !== undefined) fields.activity = body.activity;
  if (body.target_minutes !== undefined) fields.target_minutes = body.target_minutes;
  if (body.status !== undefined) fields.status = body.status;
  if (body.node_id !== undefined) fields.node_id = body.node_id;
  return fields;
}

function validPlanItem(fields, { partial = false } = {}) {
  if (!partial || fields.date !== undefined) {
    if (typeof fields.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fields.date)) return 'INVALID_DATE';
  }
  if (!partial || fields.activity !== undefined) {
    if (typeof fields.activity !== 'string' || fields.activity.trim().length === 0) return 'INVALID_ACTIVITY';
  }
  if (fields.target_minutes !== undefined) {
    const minutes = Number(fields.target_minutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) return 'INVALID_MINUTES';
    fields.target_minutes = minutes;
  }
  if (fields.status !== undefined && !PLAN_STATUSES.has(fields.status)) return 'INVALID_STATUS';
  return null;
}

function goalIdForUnit(unitId) {
  const unit = getUnit(db, unitId);
  if (!unit) return undefined;
  return getConversationGoal(db, unit.conversation_id)?.goal_id ?? null;
}

app.post('/api/plan-items', async (req, reply) => {
  const fields = planItemFields(req.body);
  if (fields.date === undefined) fields.date = today();
  if (fields.activity === undefined) fields.activity = '复习';
  const error = validPlanItem(fields);
  if (error) return reply.code(400).send({ code: error, message: error });
  const unitId = typeof req.body?.unit_id === 'string' && req.body.unit_id ? req.body.unit_id : null;
  let goalId;
  if (unitId) {
    if (!getUnit(db, unitId)) {
      return reply.code(404).send({ code: 'UNIT_NOT_FOUND', message: 'unit not found' });
    }
    goalId = goalIdForUnit(unitId) ?? null;
  } else {
    goalId = getActiveGoal(db)?.id ?? null;
  }
  const item = addPlanItem(db, {
    date: fields.date,
    activity: fields.activity.trim(),
    targetMinutes: fields.target_minutes ?? 20,
    nodeId: fields.node_id ?? 'context-and-rag',
    goalId,
  });
  return reply.code(201).send({
    item,
    plan: getPlanItems(db, { range: 'all', goalId: item.goal_id ?? null }),
  });
});

app.patch('/api/plan-items/:id', async (req, reply) => {
  const fields = planItemFields(req.body);
  const error = validPlanItem(fields, { partial: true });
  if (error) return reply.code(400).send({ code: error, message: error });
  if (fields.activity !== undefined) fields.activity = fields.activity.trim();
  const item = updatePlanItem(db, req.params.id, fields);
  if (!item) return reply.code(404).send({ code: 'PLAN_ITEM_NOT_FOUND', message: 'plan item not found' });
  return {
    item,
    plan: getPlanItems(db, { range: 'all', goalId: item.goal_id ?? null }),
  };
});

app.delete('/api/plan-items/:id', async (req, reply) => {
  const existing = getPlanItem(db, req.params.id);
  if (!existing) return reply.code(404).send({ code: 'PLAN_ITEM_NOT_FOUND', message: 'plan item not found' });
  deletePlanItem(db, req.params.id);
  return {
    ok: true,
    plan: getPlanItems(db, { range: 'all', goalId: existing.goal_id ?? null }),
  };
});

app.post('/api/plan-change-requests/:id/confirm', async (req, reply) => {
  const result = confirmPlanChange(db, req.params.id);
  if (!result) return reply.code(404).send({ code: 'PLAN_CHANGE_NOT_FOUND', message: 'plan change not found' });
  const goalId = goalIdForUnit(result.request.unit_id);
  const plan =
    goalId === undefined
      ? getPlanItems(db, { range: 'all' })
      : getPlanItems(db, { range: 'all', goalId: goalId ?? null });
  return { ...result, plan };
});

app.post('/api/plan-change-requests/:id/reject', async (req, reply) => {
  const result = rejectPlanChange(db, req.params.id);
  if (!result) return reply.code(404).send({ code: 'PLAN_CHANGE_NOT_FOUND', message: 'plan change not found' });
  return result;
});

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

function idempotencyKeyFrom(req) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

function replayStoredSse(reply, stored) {
  reply.hijack();
  reply.raw.writeHead(200, SSE_HEADERS);
  const send = (event, data) => {
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('start', {
    type: 'start',
    turn_id: stored.turn_id,
    phase: stored.phase,
    scope: stored.scope,
    preface: stored.preface,
    affect: stored.affect,
    mode: stored.mode,
  });
  if (stored.answer) send('delta', { text: stored.answer });
  send('done', stored);
  reply.raw.end();
}

app.post('/api/units/:id/turns', async (req, reply) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_TEXT', message: 'text is required' });
  }
  const idempotencyKey = idempotencyKeyFrom(req);
  if (idempotencyKey) {
    const existing = getIdempotency(db, idempotencyKey);
    if (existing?.status === 'done' && existing.result_json) {
      try {
        return JSON.parse(existing.result_json);
      } catch {
        // fall through and run again if the stored result is unreadable
      }
    }
    if (existing) {
      return reply.code(409).send({
        code: 'TURN_IN_PROGRESS',
        message: 'same idempotency key is already running',
      });
    }
    beginIdempotency(db, { key: idempotencyKey, unitId: req.params.id });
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
    if (idempotencyKey) {
      completeIdempotency(db, {
        key: idempotencyKey,
        turnId: result.turn_id,
        result,
      });
    }
    return result;
  } catch (error) {
    if (idempotencyKey) failIdempotency(db, idempotencyKey);
    req.log.error(error);
    return reply.code(400).send({
      code: 'TURN_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

app.post('/api/units/:id/turns/stream', async (req, reply) => {
  const { text } = req.body ?? {};
  if (typeof text !== 'string' || text.trim().length === 0) {
    return reply.code(400).send({ code: 'EMPTY_TEXT', message: 'text is required' });
  }

  const idempotencyKey = idempotencyKeyFrom(req);
  if (idempotencyKey) {
    const existing = getIdempotency(db, idempotencyKey);
    if (existing?.status === 'done' && existing.result_json) {
      try {
        replayStoredSse(reply, JSON.parse(existing.result_json));
        return;
      } catch {
        failIdempotency(db, idempotencyKey);
      }
    } else if (existing) {
      return reply.code(409).send({
        code: 'TURN_IN_PROGRESS',
        message: 'same idempotency key is already running',
      });
    }
    beginIdempotency(db, { key: idempotencyKey, unitId: req.params.id });
  }

  reply.hijack();
  reply.raw.writeHead(200, SSE_HEADERS);

  const send = (event, data) => {
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await runTurn(db, {
      unitId: req.params.id,
      userText: text.trim(),
      mode: 'text',
      embeddingProvider,
      retrievalConfig,
      reranker,
      onEvent: (event) => send(event.type, event),
      onDelta: (delta) => send('delta', { text: delta }),
    });
    if (idempotencyKey) {
      completeIdempotency(db, {
        key: idempotencyKey,
        turnId: result.turn_id,
        result,
      });
    }
    send('done', result);
    reply.raw.end();
  } catch (error) {
    if (idempotencyKey) failIdempotency(db, idempotencyKey);
    send('error', {
      code: 'TURN_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
    reply.raw.end();
  }
});

app.get('/api/conversations/:id/state', async (req, reply) => {
  const state = getState(db, req.params.id);
  if (!state) return reply.code(404).send({ code: 'CONVERSATION_NOT_FOUND', message: 'conversation not found' });
  return state;
});

app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api') || req.url === '/agent') {
    return reply.code(404).send({ code: 'NOT_FOUND', message: 'not found' });
  }
  if (HAS_DIST) return reply.sendFile('index.html');
  return reply.code(404).send({ code: 'NOT_FOUND', message: 'not found' });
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
