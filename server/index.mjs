import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  openDb,
  createConversation,
  createUnit,
  getConversation,
  getState,
  getPlanItems,
  getMemory,
  findMaterialByHash,
  insertMaterial,
  listMaterials,
} from './db.mjs';
import { runTurn } from './agent.mjs';

const PORT = Number(process.env.AGENT_PORT ?? 8787);
const HOST = '127.0.0.1';
const MATERIAL_DIR = resolve('data/materials');
await mkdir(MATERIAL_DIR, { recursive: true });

const db = openDb();
const consoleHtml = readFileSync(new URL('./console.html', import.meta.url), 'utf8');
const app = Fastify({ logger: false });
await app.register(multipart, { limits: { fileSize: 30 * 1024 * 1024, files: 40 } });

app.get('/', async (_req, reply) => reply.redirect('/agent'));
app.get('/agent', async (_req, reply) => reply.type('text/html; charset=utf-8').send(consoleHtml));
app.get('/api/health', async () => ({ ok: true, db: 'agent-skeleton', at: new Date().toISOString() }));

app.get('/api/materials', async () => ({ materials: listMaterials(db) }));

app.post('/api/materials', async (req, reply) => {
  const saved = [];
  const errors = [];
  const allowed = new Set(['.pdf', '.md', '.txt', '.html', '.htm']);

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
      const existing = findMaterialByHash(db, hash);
      if (existing) {
        saved.push({
          id: existing.id,
          title: existing.title,
          filename: existing.filename,
          format: existing.format,
          size_bytes: existing.size_bytes,
          status: existing.status,
          text_chars: existing.text_chars,
          created_at: existing.created_at,
          duplicate: true,
        });
        continue;
      }

      const id = `mat_${randomUUID()}`;
      const safeName = original.replace(/[^\p{L}\p{N}._ -]+/gu, '_');
      const storedPath = join(MATERIAL_DIR, `${id}-${safeName}`);
      await writeFile(storedPath, buffer);

      const isText = ['.md', '.txt', '.html', '.htm'].includes(ext);
      const text = isText ? buffer.toString('utf8') : null;
      const material = {
        id,
        title: original.slice(0, original.length - ext.length),
        filename: original,
        format: ext.slice(1),
        sizeBytes: buffer.length,
        status: isText ? 'ready' : 'pending',
        textChars: text ? text.length : null,
        contentHash: hash,
        storedPath,
      };
      insertMaterial(db, material);
      saved.push({
        id,
        title: material.title,
        filename: original,
        format: material.format,
        size_bytes: material.sizeBytes,
        status: material.status,
        text_chars: material.textChars,
        created_at: new Date().toISOString(),
        duplicate: false,
      });
    }
  } catch (error) {
    return reply.code(413).send({
      code: 'UPLOAD_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const code = saved.length > 0 ? 201 : 400;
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
    const result = await runTurn(db, { unitId: req.params.id, userText: text.trim(), mode: 'text' });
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
  console.log(`db: ${new URL('../data/agent-skeleton.db', import.meta.url).pathname}`);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
