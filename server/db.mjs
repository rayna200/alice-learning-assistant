import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_DB = resolve('data/agent-skeleton.db');

export const SESSION_MODES = ['explain', 'quiz', 'interview', 'review'];

export function normalizeMode(mode) {
  return SESSION_MODES.includes(mode) ? mode : 'explain';
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS learner_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  preferences_json TEXT NOT NULL DEFAULT '{}',
  weak_points_json TEXT NOT NULL DEFAULT '[]',
  history_summary TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  current_topic TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_units (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  node_id TEXT NOT NULL,
  teaching_mode TEXT NOT NULL DEFAULT 'explain',
  target_minutes INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'active',
  score_summary_json TEXT NOT NULL DEFAULT '{}',
  active_question_json TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES learning_units(id),
  mode TEXT NOT NULL DEFAULT 'text',
  intent TEXT,
  status TEXT NOT NULL DEFAULT 'done',
  trace_ref TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  text TEXT NOT NULL,
  speech_text TEXT,
  citations_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  step_no INTEGER NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_ref TEXT,
  status TEXT NOT NULL,
  latency_ms INTEGER,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  type TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_summaries (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('profile','conversation','unit')),
  scope_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  weak_points_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE(scope, scope_id)
);

CREATE TABLE IF NOT EXISTS study_plan_items (
  id TEXT PRIMARY KEY,
  week_start TEXT NOT NULL,
  date TEXT NOT NULL,
  node_id TEXT NOT NULL,
  activity TEXT NOT NULL,
  target_minutes INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'planned',
  source TEXT NOT NULL DEFAULT 'user',
  confirmed INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_change_requests (
  id TEXT PRIMARY KEY,
  unit_id TEXT,
  change_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  format TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready','pending','failed')),
  embedding_status TEXT NOT NULL DEFAULT 'pending',
  text_chars INTEGER,
  content_hash TEXT NOT NULL UNIQUE,
  stored_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(id),
  title TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id),
  title TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  page_start INTEGER,
  page_end INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES sections(id),
  material_id TEXT NOT NULL REFERENCES materials(id),
  chapter_title TEXT NOT NULL,
  section_title TEXT NOT NULL,
  page INTEGER,
  ordinal INTEGER NOT NULL,
  text TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunk_embeddings (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id),
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_sessions (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES learning_units(id),
  node_id TEXT NOT NULL,
  material_id TEXT,
  status TEXT NOT NULL DEFAULT 'ready',
  question_count INTEGER NOT NULL DEFAULT 0,
  current_index INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES quiz_sessions(id),
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  public_json TEXT NOT NULL,
  internal_json TEXT NOT NULL,
  source_chunk_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_attempts (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL UNIQUE REFERENCES quiz_questions(id),
  user_answer TEXT NOT NULL,
  score REAL NOT NULL,
  band TEXT NOT NULL,
  missing_points_json TEXT NOT NULL DEFAULT '[]',
  feedback TEXT NOT NULL,
  model TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chapters_material ON chapters(material_id);
CREATE INDEX IF NOT EXISTS idx_sections_chapter ON sections(chapter_id);
CREATE INDEX IF NOT EXISTS idx_chunks_material ON chunks(material_id);
CREATE INDEX IF NOT EXISTS idx_chunks_section ON chunks(section_id);
CREATE INDEX IF NOT EXISTS idx_quiz_questions_session ON quiz_questions(session_id);
CREATE INDEX IF NOT EXISTS idx_quiz_sessions_unit ON quiz_sessions(unit_id);
`;

function now() {
  return new Date().toISOString();
}

function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function weekStartFor(date) {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((dow + 6) % 7));
}

function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function openDb(path = DEFAULT_DB) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const turnColumns = db.prepare('PRAGMA table_info(turns)').all();
  if (!turnColumns.some((column) => column.name === 'intent')) {
    db.exec('ALTER TABLE turns ADD COLUMN intent TEXT');
  }
  const unitColumns = db.prepare('PRAGMA table_info(learning_units)').all();
  if (!unitColumns.some((column) => column.name === 'active_question_json')) {
    db.exec('ALTER TABLE learning_units ADD COLUMN active_question_json TEXT');
  }
  const materialColumns = db.prepare('PRAGMA table_info(materials)').all();
  if (!materialColumns.some((column) => column.name === 'embedding_status')) {
    db.exec("ALTER TABLE materials ADD COLUMN embedding_status TEXT NOT NULL DEFAULT 'pending'");
  }
  db.prepare(
    `UPDATE learning_units SET teaching_mode = 'explain'
     WHERE teaching_mode NOT IN ('explain', 'quiz', 'interview', 'review')`,
  ).run();
  seedProfile(db);
  seedPlan(db);
  return db;
}

export function freshDb(path = DEFAULT_DB) {
  rmSync(path, { force: true });
  return openDb(path);
}

function seedProfile(db) {
  const history = '用户正在从产品/方案视角学习 AI 与 Agent；上次卡在 attention 的 Q/K/V 分工。';
  const weakPoints = ['Q/K/V 的分工'];
  const exists = db.prepare('SELECT id FROM learner_profile WHERE id = 1').get();
  if (!exists) {
    db.prepare(
      `INSERT INTO learner_profile (id, preferences_json, weak_points_json, history_summary, updated_at)
       VALUES (1, ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        explanation_style: '先例子后定义',
        pace: '慢一点',
        language: '中文',
      }),
      JSON.stringify(weakPoints),
      history,
      now(),
    );
  }
  const memory = db
    .prepare('SELECT id FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get('profile', '1');
  if (!memory) {
    db.prepare(
      `INSERT INTO memory_summaries (id, scope, scope_id, summary, weak_points_json, updated_at)
       VALUES (?, 'profile', '1', ?, ?, ?)`,
    ).run(`mem_profile_1`, history, JSON.stringify(weakPoints), now());
  }
}

function seedPlan(db) {
  const exists = db.prepare('SELECT id FROM study_plan_items LIMIT 1').get();
  if (exists) return;
  const d = today();
  const weekStart = weekStartFor(d);
  const items = [
    { date: d, node_id: 'context-and-rag', activity: '复习 RAG：检索 + 引用', minutes: 20 },
    { date: d, node_id: 'agent-loop', activity: '读 Agent 循环 3.1', minutes: 20 },
    { date: addDays(d, 1), node_id: 'memory', activity: '读记忆 3.2，做 2 道题', minutes: 20 },
    { date: addDays(d, 2), node_id: 'eval-and-guardrails', activity: '回顾评估与护栏', minutes: 20 },
  ];
  const stmt = db.prepare(
    `INSERT INTO study_plan_items
     (id, week_start, date, node_id, activity, target_minutes, status, source, confirmed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'planned', 'user', 1, ?, ?)`,
  );
  for (const item of items) {
    stmt.run(randomUUID(), weekStart, item.date, item.node_id, item.activity, item.minutes, now(), now());
  }
}

export function createConversation(db, { title, topic = null }) {
  const id = `c_${randomUUID()}`;
  const ts = now();
  db.prepare(
    `INSERT INTO conversations (id, title, current_topic, status, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?)`,
  ).run(id, title, topic, ts, ts);
  return id;
}

export function createUnit(db, { conversationId, nodeId, teachingMode = 'explain', targetMinutes = 20 }) {
  const id = `u_${randomUUID()}`;
  db.prepare(
    `INSERT INTO learning_units
     (id, conversation_id, node_id, teaching_mode, target_minutes, status, score_summary_json, started_at)
     VALUES (?, ?, ?, ?, ?, 'active', '{}', ?)`,
  ).run(id, conversationId, nodeId, normalizeMode(teachingMode), targetMinutes, now());
  return id;
}

export function updateUnitMode(db, unitId, mode) {
  const normalized = normalizeMode(mode);
  db.prepare(
    'UPDATE learning_units SET teaching_mode = ?, active_question_json = NULL WHERE id = ?',
  ).run(normalized, unitId);
  return normalized;
}

export function getActiveQuestion(db, unitId) {
  const row = db.prepare('SELECT active_question_json FROM learning_units WHERE id = ?').get(unitId);
  return safeJson(row?.active_question_json, null);
}

export function setActiveQuestion(db, unitId, question) {
  db.prepare('UPDATE learning_units SET active_question_json = ? WHERE id = ?').run(
    JSON.stringify(question),
    unitId,
  );
}

export function clearActiveQuestion(db, unitId) {
  db.prepare('UPDATE learning_units SET active_question_json = NULL WHERE id = ?').run(unitId);
}

export function createTurn(db, { unitId, mode = 'text' }) {
  const id = `t_${randomUUID()}`;
  db.prepare(
    `INSERT INTO turns (id, unit_id, mode, status, started_at) VALUES (?, ?, ?, 'active', ?)`,
  ).run(id, unitId, mode, now());
  return id;
}

export function finishTurn(db, turnId, traceRef) {
  db.prepare(`UPDATE turns SET status = 'done', trace_ref = ?, ended_at = ? WHERE id = ?`).run(
    traceRef,
    now(),
    turnId,
  );
}

export function addMessage(db, { turnId, role, text, speechText = null, citations = [] }) {
  db.prepare(
    `INSERT INTO messages (id, turn_id, role, text, speech_text, citations_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `m_${randomUUID()}`,
    turnId,
    role,
    text,
    speechText,
    JSON.stringify(citations),
    now(),
  );
}

export function addToolCall(db, { turnId, stepNo, tool, args, result, status = 'ok', latencyMs = 0, errorCode = null }) {
  const id = `tc_${randomUUID()}`;
  db.prepare(
    `INSERT INTO tool_calls
     (id, turn_id, step_no, tool, args_json, result_ref, status, latency_ms, error_code, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    turnId,
    stepNo,
    tool,
    JSON.stringify(args),
    JSON.stringify(result),
    status,
    latencyMs,
    errorCode,
    now(),
  );
  return id;
}

export function addEvent(db, { turnId, type, payload = {} }) {
  db.prepare(
    `INSERT INTO turn_events (turn_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)`,
  ).run(turnId, type, JSON.stringify(payload), now());
}

export function getConversation(db, id) {
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

export function getUnit(db, id) {
  return db.prepare('SELECT * FROM learning_units WHERE id = ?').get(id);
}

export function getUnitContext(db, unitId) {
  const unit = getUnit(db, unitId);
  if (!unit) throw new Error(`unit not found: ${unitId}`);
  const conversation = getConversation(db, unit.conversation_id);
  const profile = db.prepare('SELECT * FROM learner_profile WHERE id = 1').get();
  const unitMemory = getMemory(db, 'unit', unitId);
  const conversationMemory = getMemory(db, 'conversation', unit.conversation_id);
  const profileMemory = getMemory(db, 'profile', '1');
  const recentTurns = db
    .prepare(
      `SELECT t.id, t.mode, t.status, t.started_at,
              (SELECT text FROM messages WHERE turn_id = t.id AND role = 'user' ORDER BY created_at LIMIT 1) AS user_text,
              (SELECT text FROM messages WHERE turn_id = t.id AND role = 'assistant' ORDER BY created_at DESC LIMIT 1) AS assistant_text
       FROM turns t WHERE t.unit_id = ? ORDER BY t.started_at DESC LIMIT 6`,
    )
    .all(unitId)
    .reverse();
  const plan = getPlanItems(db, { range: 'all' }).slice(0, 8);
  return {
    unit,
    conversation,
    profile: {
      ...profile,
      preferences: safeJson(profile?.preferences_json, {}),
      weak_points: safeJson(profile?.weak_points_json, []),
    },
    memory: {
      unit: unitMemory,
      conversation: conversationMemory,
      profile: profileMemory,
    },
    recentTurns,
    plan,
  };
}

export function getMemory(db, scope, scopeId) {
  const row = db
    .prepare('SELECT * FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get(scope, scopeId);
  if (!row) return null;
  return { ...row, weak_points: safeJson(row.weak_points_json, []) };
}

export function upsertMemory(db, { scope, scopeId, summary, weakPoints = [] }) {
  const existing = db
    .prepare('SELECT id FROM memory_summaries WHERE scope = ? AND scope_id = ?')
    .get(scope, scopeId);
  if (existing) {
    db.prepare(
      `UPDATE memory_summaries SET summary = ?, weak_points_json = ?, updated_at = ? WHERE id = ?`,
    ).run(summary, JSON.stringify(weakPoints), now(), existing.id);
    return existing.id;
  }
  const id = `mem_${randomUUID()}`;
  db.prepare(
    `INSERT INTO memory_summaries (id, scope, scope_id, summary, weak_points_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, scope, scopeId, summary, JSON.stringify(weakPoints), now());
  return id;
}

export function getPlanItems(db, { range = 'today' } = {}) {
  const d = today();
  let rows;
  if (range === 'all') {
    rows = db.prepare('SELECT * FROM study_plan_items ORDER BY date ASC, created_at ASC').all();
  } else if (range === 'week') {
    const weekStart = weekStartFor(d);
    rows = db
      .prepare('SELECT * FROM study_plan_items WHERE date >= ? AND date < ? ORDER BY date ASC, created_at ASC')
      .all(weekStart, addDays(weekStart, 7));
  } else {
    rows = db
      .prepare('SELECT * FROM study_plan_items WHERE date = ? ORDER BY created_at ASC')
      .all(d);
  }
  return rows.map((row) => ({ ...row, confirmed: Boolean(row.confirmed) }));
}

export function addPendingPlanChange(db, { unitId, change }) {
  const id = `pcr_${randomUUID()}`;
  db.prepare(
    `INSERT INTO plan_change_requests (id, unit_id, change_json, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
  ).run(id, unitId, JSON.stringify(change), now());
  return id;
}

function planItemById(db, id) {
  const row = db.prepare('SELECT * FROM study_plan_items WHERE id = ?').get(id);
  return row ? { ...row, confirmed: Boolean(row.confirmed) } : null;
}

export function addPlanItem(db, {
  date,
  activity,
  targetMinutes = 20,
  nodeId = 'context-and-rag',
  source = 'user',
}) {
  const id = `plan_${randomUUID()}`;
  const ts = now();
  db.prepare(
    `INSERT INTO study_plan_items
     (id, week_start, date, node_id, activity, target_minutes, status, source, confirmed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, 1, ?, ?)`,
  ).run(id, weekStartFor(date), date, nodeId, activity, targetMinutes, source, ts, ts);
  return planItemById(db, id);
}

export function updatePlanItem(db, id, fields) {
  const current = planItemById(db, id);
  if (!current) return null;
  const sets = [];
  const values = [];
  if (fields.date !== undefined) {
    sets.push('date = ?', 'week_start = ?');
    values.push(fields.date, weekStartFor(fields.date));
  }
  if (fields.activity !== undefined) {
    sets.push('activity = ?');
    values.push(fields.activity);
  }
  if (fields.target_minutes !== undefined) {
    sets.push('target_minutes = ?');
    values.push(fields.target_minutes);
  }
  if (fields.status !== undefined) {
    sets.push('status = ?');
    values.push(fields.status);
  }
  if (fields.node_id !== undefined) {
    sets.push('node_id = ?');
    values.push(fields.node_id);
  }
  if (sets.length === 0) return current;
  sets.push('updated_at = ?');
  values.push(now());
  db.prepare(`UPDATE study_plan_items SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return planItemById(db, id);
}

export function deletePlanItem(db, id) {
  const result = db.prepare('DELETE FROM study_plan_items WHERE id = ?').run(id);
  return result.changes > 0;
}

function applyPlanChange(db, unit, change) {
  const action = change.action ?? (change.id ? 'update' : 'add');
  if (action === 'add') {
    return addPlanItem(db, {
      date: change.date ?? today(),
      activity: change.activity ?? '复习',
      targetMinutes: change.target_minutes ?? change.targetMinutes ?? 10,
      nodeId: change.node_id ?? unit.node_id,
      source: 'agent',
    });
  }
  if (action === 'update' && change.id) {
    return updatePlanItem(db, change.id, change);
  }
  if (action === 'remove' && change.id) {
    deletePlanItem(db, change.id);
    return null;
  }
  return null;
}

export function confirmPlanChange(db, requestId) {
  const request = db.prepare('SELECT * FROM plan_change_requests WHERE id = ?').get(requestId);
  if (!request) return null;
  const unit = getUnit(db, request.unit_id);
  if (!unit) return null;
  const change = safeJson(request.change_json, {});
  const item = applyPlanChange(db, unit, change);
  db.prepare("UPDATE plan_change_requests SET status = 'confirmed' WHERE id = ?").run(requestId);
  return { request: { ...request, status: 'confirmed' }, item, change };
}

export function rejectPlanChange(db, requestId) {
  const request = db.prepare('SELECT * FROM plan_change_requests WHERE id = ?').get(requestId);
  if (!request) return null;
  db.prepare("UPDATE plan_change_requests SET status = 'rejected' WHERE id = ?").run(requestId);
  return { ...request, status: 'rejected' };
}

export function listPlanRequests(db, conversationId) {
  return db
    .prepare(
      `SELECT p.* FROM plan_change_requests p
       JOIN learning_units u ON u.id = p.unit_id
       WHERE u.conversation_id = ? AND p.status = 'pending'
       ORDER BY p.created_at DESC`,
    )
    .all(conversationId)
    .map(({ change_json: changeJson, ...request }) => ({
      ...request,
      change: safeJson(changeJson, {}),
    }));
}

export function findMaterialByHash(db, hash) {
  return db.prepare('SELECT * FROM materials WHERE content_hash = ?').get(hash);
}

export function insertMaterial(db, {
  id,
  title,
  filename,
  format,
  sizeBytes,
  status,
  textChars,
  contentHash,
  storedPath,
}) {
  db.prepare(
    `INSERT INTO materials
     (id, title, filename, format, size_bytes, status, text_chars, content_hash, stored_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, title, filename, format, sizeBytes, status, textChars, contentHash, storedPath, now());
}

export function listMaterials(db) {
  return db.prepare(
    `SELECT m.id, m.title, m.filename, m.format, m.size_bytes, m.status,
            m.embedding_status, m.text_chars, m.stored_path, m.created_at,
            (SELECT COUNT(*) FROM chunks c WHERE c.material_id = m.id) AS chunk_count
     FROM materials m ORDER BY m.created_at DESC`,
  ).all();
}

export function getMaterial(db, id) {
  return db.prepare('SELECT * FROM materials WHERE id = ?').get(id);
}

export function updateMaterial(db, id, fields) {
  const sets = [];
  const values = [];
  for (const key of ['title', 'status', 'embedding_status', 'text_chars']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(fields[key]);
    }
  }
  if (sets.length === 0) return getMaterial(db, id);
  db.prepare(`UPDATE materials SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return getMaterial(db, id);
}

export function deleteMaterialContent(db, materialId) {
  db.prepare(
    'DELETE FROM chunk_embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE material_id = ?)',
  ).run(materialId);
  db.prepare('DELETE FROM chunks WHERE material_id = ?').run(materialId);
  db.prepare(
    'DELETE FROM sections WHERE chapter_id IN (SELECT id FROM chapters WHERE material_id = ?)',
  ).run(materialId);
  db.prepare('DELETE FROM chapters WHERE material_id = ?').run(materialId);
}

export function insertChapter(db, { id, materialId, title, ordinal }) {
  db.prepare(
    'INSERT INTO chapters (id, material_id, title, ordinal, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, materialId, title, ordinal, now());
}

export function insertSection(db, { id, chapterId, title, ordinal, pageStart, pageEnd }) {
  db.prepare(
    `INSERT INTO sections (id, chapter_id, title, ordinal, page_start, page_end, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, chapterId, title, ordinal, pageStart ?? null, pageEnd ?? null, now());
}

export function insertChunk(db, {
  id,
  sectionId,
  materialId,
  chapterTitle,
  sectionTitle,
  page,
  ordinal,
  text,
  tokenCount,
  contentHash,
}) {
  db.prepare(
    `INSERT INTO chunks
     (id, section_id, material_id, chapter_title, section_title, page, ordinal, text, token_count, content_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    sectionId,
    materialId,
    chapterTitle,
    sectionTitle,
    page ?? null,
    ordinal,
    text,
    tokenCount,
    contentHash,
    now(),
  );
}

export function insertChunkEmbedding(db, { chunkId, model, dim, vector }) {
  const buffer = Buffer.isBuffer(vector)
    ? vector
    : Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  db.prepare(
    `INSERT INTO chunk_embeddings (chunk_id, model, dim, vector, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chunk_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
       vector = excluded.vector, updated_at = excluded.updated_at`,
  ).run(chunkId, model, dim, buffer, now());
}

export function listChunks(db, { materialId = null } = {}) {
  const sql = `SELECT c.*, m.title AS material_title
    FROM chunks c JOIN materials m ON m.id = c.material_id
    ${materialId ? 'WHERE c.material_id = ?' : ''}
    ORDER BY m.created_at DESC, c.ordinal ASC`;
  const rows = materialId ? db.prepare(sql).all(materialId) : db.prepare(sql).all();
  return rows;
}

export function getChunksByIds(db, ids) {
  if (!ids || ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  return db.prepare(
    `SELECT c.*, m.title AS material_title
     FROM chunks c JOIN materials m ON m.id = c.material_id
     WHERE c.id IN (${placeholders})`,
  ).all(...ids);
}

export function listChunkEmbeddings(db, { materialId = null } = {}) {
  const sql = `SELECT e.chunk_id, e.model, e.dim, e.vector
    FROM chunk_embeddings e
    JOIN chunks c ON c.id = e.chunk_id
    ${materialId ? 'WHERE c.material_id = ?' : ''}`;
  return materialId ? db.prepare(sql).all(materialId) : db.prepare(sql).all();
}

export function createQuizSession(db, {
  unitId,
  nodeId,
  materialId = null,
  model = null,
  questions,
}) {
  const id = `qs_${randomUUID()}`;
  const ts = now();
  db.prepare(
    `INSERT INTO quiz_sessions
     (id, unit_id, node_id, material_id, status, question_count, current_index, model, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'ready', ?, 0, ?, ?, ?)`,
  ).run(id, unitId, nodeId, materialId, questions.length, model, ts, ts);
  const stmt = db.prepare(
    `INSERT INTO quiz_questions
     (id, session_id, ordinal, type, public_json, internal_json, source_chunk_ids_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
  );
  for (const question of questions) {
    stmt.run(
      question.id,
      id,
      question.ordinal,
      question.type,
      JSON.stringify(question.public),
      JSON.stringify(question.internal),
      JSON.stringify(question.sourceChunkIds),
      ts,
    );
  }
  return getQuizSession(db, id);
}

export function getQuizSession(db, id) {
  const session = db.prepare('SELECT * FROM quiz_sessions WHERE id = ?').get(id);
  if (!session) return null;
  const questions = listQuizQuestions(db, id);
  return { ...session, questions };
}

export function listQuizQuestions(db, sessionId) {
  return db.prepare(
    `SELECT * FROM quiz_questions WHERE session_id = ? ORDER BY ordinal ASC`,
  ).all(sessionId).map((row) => ({
    ...row,
    public: safeJson(row.public_json, {}),
    internal: safeJson(row.internal_json, {}),
    source_chunk_ids: safeJson(row.source_chunk_ids_json, []),
  }));
}

export function getActiveQuizSession(db, unitId) {
  const row = db.prepare(
    `SELECT * FROM quiz_sessions
     WHERE unit_id = ? AND status IN ('ready', 'active') AND current_index < question_count
     ORDER BY created_at DESC LIMIT 1`,
  ).get(unitId);
  return row ? getQuizSession(db, row.id) : null;
}

export function updateQuizSession(db, id, fields) {
  const sets = [];
  const values = [];
  for (const key of ['status', 'current_index', 'model']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(fields[key]);
    }
  }
  if (sets.length === 0) return getQuizSession(db, id);
  sets.push('updated_at = ?');
  values.push(now());
  db.prepare(`UPDATE quiz_sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  return getQuizSession(db, id);
}

export function getQuizQuestion(db, id) {
  const row = db.prepare('SELECT * FROM quiz_questions WHERE id = ?').get(id);
  if (!row) return null;
  const session = db.prepare('SELECT * FROM quiz_sessions WHERE id = ?').get(row.session_id);
  return {
    ...row,
    public: safeJson(row.public_json, {}),
    internal: safeJson(row.internal_json, {}),
    source_chunk_ids: safeJson(row.source_chunk_ids_json, []),
    session,
  };
}

export function getQuizAttempt(db, questionId) {
  const row = db.prepare('SELECT * FROM quiz_attempts WHERE question_id = ?').get(questionId);
  return row ? { ...row, missing_points: safeJson(row.missing_points_json, []) } : null;
}

export function insertQuizAttempt(db, {
  questionId,
  userAnswer,
  score,
  band,
  missingPoints = [],
  feedback,
  model = null,
  latencyMs = null,
}) {
  const id = `qa_${randomUUID()}`;
  db.prepare(
    `INSERT INTO quiz_attempts
     (id, question_id, user_answer, score, band, missing_points_json, feedback, model, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    questionId,
    userAnswer,
    score,
    band,
    JSON.stringify(missingPoints),
    feedback,
    model,
    latencyMs,
    now(),
  );
  return getQuizAttempt(db, questionId);
}

export function listConversations(db) {
  return db
    .prepare(
      `SELECT c.id, c.title, c.current_topic, c.created_at,
              (SELECT COUNT(*) FROM messages m
               JOIN turns t ON t.id = m.turn_id
               JOIN learning_units u ON u.id = t.unit_id
               WHERE u.conversation_id = c.id) AS message_count,
              (SELECT MAX(t.started_at) FROM turns t
               JOIN learning_units u ON u.id = t.unit_id
               WHERE u.conversation_id = c.id) AS last_active_at
       FROM conversations c
       ORDER BY COALESCE(last_active_at, c.created_at) DESC
       LIMIT 50`,
    )
    .all();
}

export function getState(db, conversationId) {
  const conversation = getConversation(db, conversationId);
  if (!conversation) return null;
  const units = db
    .prepare('SELECT * FROM learning_units WHERE conversation_id = ? ORDER BY started_at DESC')
    .all(conversationId)
    .map((unit) => ({
      ...unit,
      active_question: safeJson(unit.active_question_json, null),
    }));
  const turns = db
    .prepare(
      `SELECT t.*, u.node_id FROM turns t
       JOIN learning_units u ON u.id = t.unit_id
       WHERE u.conversation_id = ? ORDER BY t.started_at DESC LIMIT 20`,
    )
    .all(conversationId);
  const messages = db
    .prepare(
      `SELECT m.id, m.turn_id, m.role, m.text, m.speech_text, m.citations_json, m.created_at, t.intent
       FROM messages m
       JOIN turns t ON t.id = m.turn_id
       JOIN learning_units u ON u.id = t.unit_id
       WHERE u.conversation_id = ?
       ORDER BY t.started_at ASC, m.created_at ASC,
         CASE m.role WHEN 'user' THEN 0 ELSE 1 END`,
    )
    .all(conversationId)
    .map(({ citations_json: citationsJson, ...message }) => ({
      ...message,
      citations: safeJson(citationsJson, []),
    }));
  const memory = db
    .prepare('SELECT * FROM memory_summaries WHERE (scope = ? AND scope_id = ?) OR (scope = ? AND scope_id = ?)')
    .all('conversation', conversationId, 'profile', '1');
  return {
    conversation,
    units,
    turns,
    messages,
    memory,
    plan: getPlanItems(db, { range: 'all' }),
    plan_requests: listPlanRequests(db, conversationId),
  };
}

export function safeJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export { DEFAULT_DB, today, now };
