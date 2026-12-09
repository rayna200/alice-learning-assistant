import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_DB = resolve('data/agent-skeleton.db');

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
  text_chars INTEGER,
  content_hash TEXT NOT NULL UNIQUE,
  stored_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);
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
  ).run(id, conversationId, nodeId, teachingMode, targetMinutes, now());
  return id;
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
    `SELECT id, title, filename, format, size_bytes, status, text_chars, created_at
     FROM materials ORDER BY created_at DESC`,
  ).all();
}

export function getState(db, conversationId) {
  const conversation = getConversation(db, conversationId);
  if (!conversation) return null;
  const units = db
    .prepare('SELECT * FROM learning_units WHERE conversation_id = ? ORDER BY started_at DESC')
    .all(conversationId);
  const turns = db
    .prepare(
      `SELECT t.*, u.node_id FROM turns t
       JOIN learning_units u ON u.id = t.unit_id
       WHERE u.conversation_id = ? ORDER BY t.started_at DESC LIMIT 20`,
    )
    .all(conversationId);
  const memory = db
    .prepare('SELECT * FROM memory_summaries WHERE (scope = ? AND scope_id = ?) OR (scope = ? AND scope_id = ?)')
    .all('conversation', conversationId, 'profile', '1');
  return { conversation, units, turns, memory, plan: getPlanItems(db, { range: 'all' }) };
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
